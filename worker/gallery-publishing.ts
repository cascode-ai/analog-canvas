import { authorEvidence, retainedCheck } from "./gallery-simulation-checks";
import { confirmed, refused, restricted } from "./open-circuit";
import { galleryRights } from "./usage-policy";
import { proposesGalleryTerms } from "../apps/editor/src/open-circuit";
// Publishing: a submission, an entry's update, and the routes of a
// publisher's quota, submissions and version history.

import {
  galleryDetails,
  publicationAccountChanged,
} from "./gallery-details-request";
import { designExtractsNetlist } from "@icm/netlist";
import { galleryComponentCount } from "./gallery-components";
import {
  CURRENT_PROJECT_FILE_VERSION,
  parseProject,
  serializeCompactProject,
} from "@icm/project-protocol";
import { builtInSymbols, createProjectSymbolResolver } from "@icm/symbols";
import {
  draftingCoverMessage,
  projectDraftingCover,
  type CircuitProject,
} from "@icm/model";
import { galleryStatsOf, galleryStatsSourceOf } from "./gallery-stats-sources";
import {
  AI_ACCOUNT_PROVIDER,
  hasBearer,
  ownerTokenUserOf,
  sessionUserOf,
} from "./auth";
import { sameOrigin } from "./same-origin";
import {
  aiSeatOf,
  dailySubmissionLimit,
  isAiSeatEntry,
  GALLERY_MAX_AUTHOR_LENGTH,
  GALLERY_MAX_DESCRIPTION_LENGTH,
  GALLERY_MAX_NAME_LENGTH,
  GALLERY_MAX_PROJECT_BYTES,
  sanitizeGalleryTags,
  wrapTags,
  type GalleryEnv,
} from "./gallery-store";
import {
  callGallery,
  entryManager,
  fieldText,
  readsTestbench,
  recoverFormulaPreview,
  renderPreview,
} from "./gallery-requests";
import {
  storedProject,
  withTestbench,
  withoutTestbench,
} from "./gallery-testbench";
import { withGalleryStore } from "./gallery-datasets";
import { canonicalGalleryTags } from "../apps/editor/src/gallery-concepts";
import { gallerySourceOfEntryId, type GallerySource } from "./gallery-sources";

/** Public circuits an account must have published to fix others' drawings. */
const FIX_CONTRIBUTIONS = 10;

/**
 * Whether an account fixes drawings that are not its own, a reference
 * dataset's or another account's circuit: the Owner, admins and moderators
 * always; anyone else once they have published FIX_CONTRIBUTIONS public
 * circuits of their own.
 */
async function fixAccess(
  env: GalleryEnv,
  user: { id: string; isOwner?: boolean; isAdmin?: boolean; role?: string },
): Promise<{ allowed: boolean; contributions: number; needed: number }> {
  const { payload } = await callGallery<{ count?: number }>(
    env,
    "contributions",
    { ownerUserId: user.id },
  );
  const contributions = Number(payload.count ?? 0);
  return {
    allowed:
      user.isOwner === true ||
      user.isAdmin === true ||
      user.role === "moderator" ||
      contributions >= FIX_CONTRIBUTIONS,
    contributions,
    needed: FIX_CONTRIBUTIONS,
  };
}

/**
 * The publisher's AI mark: true or false when the request gives one,
 * undefined when it leaves the mark alone, null when it is not a boolean.
 */
function aiMark(value: unknown): boolean | undefined | null {
  if (value === undefined) return undefined;
  return typeof value === "boolean" ? value : null;
}

function publicationBindingFields(body: {
  cloudProjectId?: unknown;
  expectedGalleryEntryId?: unknown;
}): { cloudProjectId?: string; expectedGalleryEntryId?: string | null } | null {
  if (body.cloudProjectId === undefined) return {};
  if (
    typeof body.cloudProjectId !== "string" ||
    !body.cloudProjectId ||
    !(
      body.expectedGalleryEntryId === null ||
      (typeof body.expectedGalleryEntryId === "string" &&
        body.expectedGalleryEntryId.length > 0)
    )
  )
    return null;
  return {
    cloudProjectId: body.cloudProjectId,
    expectedGalleryEntryId: body.expectedGalleryEntryId,
  };
}

/**
 * A Project that draws in the sheet's own color covers part of its drawing,
 * as hand-made wire "hops" masked the wires they crossed: the Gallery
 * publishes none (2026-10-13).
 */
function coveringDrafting(project: CircuitProject): Response | null {
  const cover = projectDraftingCover(project);
  return cover
    ? Response.json(
        {
          error: "drafting-cover",
          message: draftingCoverMessage(cover.objectId, cover.color),
        },
        { status: 400 },
      )
    : null;
}

/**
 * Validate a community subcomponent's target parent id and caller permission
 * (#2658): public, top-level community entry, owned by the caller unless
 * privileged.
 */
async function resolveCommunityParent(
  env: GalleryEnv,
  user: { id: string },
  privileged: boolean,
  rawParentId: unknown,
  selfId?: string,
): Promise<
  | {
      ok: true;
      parentId: string;
      author: string | undefined;
      ownerUserId: string | null;
      aiGenerated: boolean;
    }
  | { ok: false; response: Response }
> {
  if (
    typeof rawParentId !== "string" ||
    rawParentId.length === 0 ||
    rawParentId === selfId ||
    gallerySourceOfEntryId(rawParentId) !== null
  ) {
    return {
      ok: false,
      response: Response.json({ error: "invalid-parent" }, { status: 400 }),
    };
  }
  const parent = await callGallery<{
    entry?: { author?: string; parentEntryId?: string; aiGenerated?: boolean };
    status?: string;
    ownerUserId?: string | null;
  }>(env, "any-entry", { id: rawParentId });
  if (
    parent.status !== 200 ||
    parent.payload.status !== "public" ||
    parent.payload.entry?.parentEntryId
  ) {
    return {
      ok: false,
      response: Response.json({ error: "invalid-parent" }, { status: 400 }),
    };
  }
  const ownsParent =
    parent.payload.ownerUserId != null &&
    parent.payload.ownerUserId === user.id;
  if (!privileged && !ownsParent) {
    return {
      ok: false,
      response: Response.json({ error: "forbidden" }, { status: 403 }),
    };
  }
  return {
    ok: true,
    parentId: rawParentId,
    author: parent.payload.entry?.author,
    ownerUserId: parent.payload.ownerUserId ?? null,
    aiGenerated: parent.payload.entry?.aiGenerated === true,
  };
}

/**
 * A fix of a reference dataset's drawing from the editor. Only the drawing
 * changes: the dataset's name, description, tags and byline stay, and the
 * fixer is recorded (an `edit` fix) and named beside the byline.
 */
export async function handleDatasetEntryEdit(
  request: Request,
  env: GalleryEnv,
  source: GallerySource,
  id: string,
): Promise<Response> {
  if (!sameOrigin(request)) {
    return Response.json({ error: "forbidden" }, { status: 403 });
  }
  const user = await sessionUserOf(request, env);
  if (!user) return Response.json({ error: "unauthorized" }, { status: 401 });
  const access = await fixAccess(env, user);
  if (!access.allowed)
    return Response.json(
      {
        error: "fix-locked",
        contributions: access.contributions,
        needed: access.needed,
      },
      { status: 403 },
    );
  const store = withGalleryStore(env, source);
  const existing = await callGallery<{
    entry?: {
      name: string;
      author: string;
      description: string;
      tags: string[];
    };
    testbench?: string | null;
  }>(store, "any-entry", { id });
  const current = existing.payload.entry;
  if (existing.status !== 200 || !current)
    return Response.json({ error: "not-found" }, { status: 404 });
  const body = (await request.json().catch(() => null)) as {
    projectText?: unknown;
  } | null;
  if (typeof body?.projectText !== "string")
    return Response.json({ error: "invalid-project" }, { status: 400 });
  if (
    new TextEncoder().encode(body.projectText).length >
    GALLERY_MAX_PROJECT_BYTES
  )
    return Response.json({ error: "too-large" }, { status: 413 });
  let project: CircuitProject;
  try {
    project = parseProject(body.projectText);
  } catch {
    return Response.json({ error: "invalid-project" }, { status: 400 });
  }
  const cover = coveringDrafting(project);
  if (cover) return cover;
  project.name = current.name;
  const stored = storedProject(serializeCompactProject(project));
  const { status, payload } = await callGallery(store, "import-entry", {
    id,
    at: new Date().toISOString(),
    name: current.name,
    author: current.author,
    editorId: user.id,
    editorName: user.displayName,
    fixKind: "edit",
    description: current.description,
    projectText: stored.projectText,
    preserveTestbench: !user.isOwner,
    testbench: stored.testbench ?? existing.payload.testbench ?? null,
    svgText: await renderPreview(
      project,
      createProjectSymbolResolver(project, builtInSymbols),
    ),
    schemaVersion: CURRENT_PROJECT_FILE_VERSION,
    netlistable: designExtractsNetlist(project) ? 1 : 0,
    componentCount: galleryComponentCount(project),
    tags: wrapTags(sanitizeGalleryTags(current.tags)),
  });
  return Response.json(payload, { status });
}

export async function handleSubmission(
  request: Request,
  env: GalleryEnv,
): Promise<Response> {
  // The Owner's scripts publish by Owner token (a browser never adds a
  // bearer by itself, so it needs no same-origin check); anyone else by
  // their same-origin session.
  const viaToken = hasBearer(request);
  if (!viaToken && !sameOrigin(request)) {
    return Response.json({ error: "forbidden" }, { status: 403 });
  }
  // Signing in is the whole gate: every signed-in user publishes straight to
  // the wall. Anonymous upload stays impossible, because an entry has to be
  // attributable to the account that submitted it.
  const user = viaToken
    ? await ownerTokenUserOf(request, env)
    : await sessionUserOf(request, env);
  if (!user) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }
  if (viaToken && !user.isOwner) {
    return Response.json({ error: "owner-only" }, { status: 403 });
  }
  const privileged =
    user.isAdmin === true || user.isOwner === true || user.role === "moderator";
  const body = (await request.json().catch(() => null)) as {
    name?: unknown;
    description?: unknown;
    tags?: unknown;
    projectText?: unknown;
    cloudProjectId?: unknown;
    expectedGalleryEntryId?: unknown;
    aiGenerated?: unknown;
    authorReport?: unknown;
    publicSimulation?: unknown;
    parentEntryId?: unknown;
    expectedAccountId?: unknown;
    sourceReceipts?: unknown;
  } | null;
  if (proposesGalleryTerms(body))
    return Response.json(
      { error: "publication-terms-inactive" },
      { status: 400 },
    );
  if (publicationAccountChanged(body?.expectedAccountId, user.id))
    return Response.json({ error: "account-changed" }, { status: 409 });
  const name = fieldText(body?.name, GALLERY_MAX_NAME_LENGTH);
  // The byline is the signed-in account's display name unless this submission
  // is a subcomponent of an existing community entry, which keeps its
  // parent's author and ownership (#2658).
  let author = user.displayName.slice(0, GALLERY_MAX_AUTHOR_LENGTH);
  let ownerUserId: string | null = user.id;
  let parentEntryId: string | null = null;
  let parentAiGenerated: boolean | undefined;
  const description = fieldText(
    body?.description,
    GALLERY_MAX_DESCRIPTION_LENGTH,
  );
  const aiGenerated = aiMark(body?.aiGenerated);
  if (
    !body ||
    !name ||
    description === null ||
    aiGenerated === null ||
    (body.publicSimulation !== undefined &&
      typeof body.publicSimulation !== "boolean")
  ) {
    return Response.json({ error: "invalid-fields" }, { status: 400 });
  }
  if (body.parentEntryId !== undefined && body.parentEntryId !== null) {
    const resolved = await resolveCommunityParent(
      env,
      user,
      privileged,
      body.parentEntryId,
    );
    if (!resolved.ok) return resolved.response;
    parentEntryId = resolved.parentId;
    author = (resolved.author ?? author).slice(0, GALLERY_MAX_AUTHOR_LENGTH);
    ownerUserId = resolved.ownerUserId;
    parentAiGenerated = resolved.aiGenerated;
  }
  const binding = publicationBindingFields(body);
  if (!binding)
    return Response.json({ error: "invalid-fields" }, { status: 400 });
  if (typeof body.projectText !== "string") {
    return Response.json({ error: "invalid-project" }, { status: 400 });
  }
  if (
    new TextEncoder().encode(body.projectText).length >
    GALLERY_MAX_PROJECT_BYTES
  ) {
    return Response.json({ error: "too-large" }, { status: 413 });
  }
  let project: CircuitProject;
  try {
    project = parseProject(body.projectText);
  } catch {
    return Response.json({ error: "invalid-project" }, { status: 400 });
  }
  const cover = coveringDrafting(project);
  if (cover) return cover;
  const grant = confirmed(body, user, "new");
  if (!grant) return refused(body, user);
  if (restricted(project, body.publicSimulation === true))
    return Response.json({ error: "private-source" }, { status: 400 });
  const projectResolver = createProjectSymbolResolver(project, builtInSymbols);
  project.name = name;
  const now = new Date();
  const report = await authorEvidence(
    body.authorReport,
    project,
    body.publicSimulation === true,
  );
  if (report === null)
    return Response.json({ error: "stale-evidence" }, { status: 409 });
  // The testbench is kept apart from the Project Code readers get (#1545).
  const stored = storedProject(serializeCompactProject(project));
  const tags = canonicalGalleryTags(body.tags);
  const { status, payload } = await callGallery<{
    id?: string;
    previewRevision?: string;
  }>(env, "submit", {
    ...binding,
    grant,
    sourceReceipts: body.sourceReceipts,
    userId: user.id,
    report,
    day: now.toISOString().slice(0, 10),
    enforceLimit: !privileged,
    limit: dailySubmissionLimit(user),
    entry: {
      // The id is drawn inside the Durable Object, which is the only place
      // that can tell whether one is already taken.
      id: "",
      // Recorded, never enforced: a circuit that does not extract is
      // published exactly the same way, it simply does not wear the badge.
      netlistable: designExtractsNetlist(project) ? 1 : 0,
      component_count: galleryComponentCount(project),
      // The publisher's word, never inferred here, except that what an AI
      // account publishes is always AI-generated. An Agent's publish asks
      // for it; a person publishing by hand ticks it themselves.
      ai_generated:
        parentEntryId !== null
          ? isAiSeatEntry(ownerUserId, author) ||
            (aiGenerated ?? parentAiGenerated) === true
            ? 1
            : 0
          : aiGenerated || user.provider === AI_ACCOUNT_PROVIDER
            ? 1
            : 0,
      name,
      author,
      description,
      created_at: now.toISOString(),
      schema_version: CURRENT_PROJECT_FILE_VERSION,
      owner_user_id: ownerUserId,
      // Recorded per submission, so an entry stays traceable to the
      // identity that published it even if the account later changes.
      submitter_email: user.email,
      submitter_provider: user.provider,
      tags: wrapTags(tags.tags),
      project_text: stored.projectText,
      testbench_text: stored.testbench,
      public_simulation: body.publicSimulation === true ? 1 : 0,
      svg_text: await renderPreview(project, projectResolver),
      parent_entry_id: parentEntryId,
    },
  });
  if (status === 429) {
    return Response.json({ error: "rate-limited" }, { status: 429 });
  }
  if (status !== 200) return Response.json(payload, { status });
  return Response.json(
    {
      id: payload.id,
      status: "public",
      previewRevision: payload.previewRevision ?? "legacy",
      tagResolutions: tags.resolutions,
    },
    { status: 201 },
  );
}

/**
 * An entry's update: its owner's, a curator's (any entry), or a fix of
 * someone else's drawing by an account fixAccess lets fix it. Every way the
 * entry keeps its byline and its current status, so editing a published
 * circuit neither takes it off the wall nor re-attributes it; anyone but
 * its owner who changes the drawing is credited as its fixer.
 */
/**
 * `PATCH /api/gallery/<id>` `{name, description}`: the name and description
 * alone, as the editor's reference window saves them; who may update the
 * entry may (its owner, admins and moderators). The drawing stays.
 */
export async function handleEntryDetails(
  request: Request,
  env: GalleryEnv,
  id: string,
): Promise<Response> {
  if (!sameOrigin(request))
    return Response.json({ error: "forbidden" }, { status: 403 });
  const user = await sessionUserOf(request, env);
  if (!user) return Response.json({ error: "unauthorized" }, { status: 401 });
  const existing = await callGallery<{ ownerUserId?: string | null }>(
    env,
    "any-entry",
    { id },
  );
  if (existing.status !== 200)
    return Response.json({ error: "not-found" }, { status: 404 });
  const privileged = user.isAdmin === true || user.role === "moderator";
  const owner =
    existing.payload.ownerUserId != null &&
    existing.payload.ownerUserId === user.id;
  if (!privileged && !owner)
    return Response.json({ error: "forbidden" }, { status: 403 });
  const details = galleryDetails(await request.json().catch(() => null));
  if (!details)
    return Response.json({ error: "invalid-fields" }, { status: 400 });
  if (publicationAccountChanged(details.expectedAccountId, user.id))
    return Response.json({ error: "account-changed" }, { status: 409 });
  const grant = confirmed(details, user, id);
  if (!grant) return refused(details, user);
  const { status, payload } = await callGallery(env, "entry-details", {
    id,
    grant,
    ...details,
    at: new Date().toISOString(),
  });
  return Response.json(payload, {
    status,
    headers: { "cache-control": "no-store" },
  });
}

export async function handleEntryUpdate(
  request: Request,
  env: GalleryEnv,
  id: string,
): Promise<Response> {
  // The Owner's scripts update by Owner token (a browser never adds a
  // bearer by itself, so it needs no same-origin check); anyone else by
  // their same-origin session.
  const viaToken = hasBearer(request);
  if (!viaToken && !sameOrigin(request)) {
    return Response.json({ error: "forbidden" }, { status: 403 });
  }
  const existing = await callGallery<{
    status?: string;
    simulationCheck?: import("@icm/simulation-service").SimulationCheck;
    entry?: {
      publicSimulation?: boolean;
      author?: string;
      name?: string;
      description?: string;
      tags?: string[];
    };
    ownerUserId?: string | null;
    projectText?: string;
    testbench?: string | null;
  }>(env, "any-entry", { id });
  if (existing.status !== 200) {
    return Response.json({ error: "not-found" }, { status: 404 });
  }
  const user = viaToken
    ? await ownerTokenUserOf(request, env)
    : await sessionUserOf(request, env);
  if (!user) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }
  if (viaToken && !user.isOwner)
    return Response.json({ error: "owner-only" }, { status: 403 });
  const privileged =
    user.isAdmin === true || user.isOwner === true || user.role === "moderator";
  const owner =
    user !== null &&
    existing.payload.ownerUserId != null &&
    existing.payload.ownerUserId === user.id;
  const body = (await request.json().catch(() => null)) as {
    name?: unknown;
    description?: unknown;
    tags?: unknown;
    projectText?: unknown;
    cloudProjectId?: unknown;
    expectedGalleryEntryId?: unknown;
    aiGenerated?: unknown;
    authorReport?: unknown;
    publicSimulation?: unknown;
    takeOver?: unknown;
    parentEntryId?: unknown;
    expectedAccountId?: unknown;
    sourceReceipts?: unknown;
    expectedPublicationFingerprint?: unknown;
  } | null;
  if (proposesGalleryTerms(body))
    return Response.json(
      { error: "publication-terms-inactive" },
      { status: 400 },
    );
  if (publicationAccountChanged(body?.expectedAccountId, user.id))
    return Response.json({ error: "account-changed" }, { status: 409 });
  // An AI account takes over another AI account's circuit as its update
  // lands (#1499; all are the Owner's), a rejected one too, which stays
  // rejected (#1540): never a person's, never for one.
  const seat = aiSeatOf(user);
  const takingOver = body?.takeOver === true && !owner;
  if (
    takingOver &&
    !(
      seat &&
      isAiSeatEntry(
        existing.payload.ownerUserId,
        existing.payload.entry?.author,
      )
    )
  )
    return Response.json({ error: "take-over-forbidden" }, { status: 403 });
  // Someone else's drawing, fixed in place as a dataset's is: only the
  // drawing changes, and its fixer is named beside the byline.
  const fixing = !privileged && !owner && !takingOver;
  // A withdrawn or rejected entry is hidden from everyone who could only fix it.
  if (fixing && existing.payload.status !== "public")
    return Response.json({ error: "not-found" }, { status: 404 });
  let parentEntryIdUpdate: string | null | undefined;
  if (body?.parentEntryId !== undefined) {
    if (!privileged && !owner) {
      return Response.json({ error: "forbidden" }, { status: 403 });
    }
    if (body.parentEntryId === null) {
      parentEntryIdUpdate = null;
    } else {
      const resolved = await resolveCommunityParent(
        env,
        user,
        privileged,
        body.parentEntryId,
        id,
      );
      if (!resolved.ok) return resolved.response;
      parentEntryIdUpdate = resolved.parentId;
    }
  }
  if (fixing) {
    const access = await fixAccess(env, user);
    if (!access.allowed)
      return Response.json(
        {
          error: "fix-locked",
          contributions: access.contributions,
          needed: access.needed,
        },
        { status: 403 },
      );
  }
  const current = existing.payload.entry;
  const name = fixing
    ? (current?.name ?? null)
    : fieldText(body?.name, GALLERY_MAX_NAME_LENGTH);
  // An update never re-attributes the entry, not even when a moderator
  // makes it: the byline stays the one the submitter published under. Only
  // a take-over moves it, to the AI account that made this version.
  const author = takingOver
    ? seat!.displayName
    : (existing.payload.entry?.author ?? "");
  const description = fixing
    ? (current?.description ?? "")
    : fieldText(body?.description, GALLERY_MAX_DESCRIPTION_LENGTH);
  const aiGenerated = fixing ? undefined : aiMark(body?.aiGenerated);
  if (
    !body ||
    !name ||
    description === null ||
    aiGenerated === null ||
    (body.publicSimulation !== undefined &&
      typeof body.publicSimulation !== "boolean")
  ) {
    return Response.json({ error: "invalid-fields" }, { status: 400 });
  }
  // A fixer's own Shelf draft stays unlinked from the entry it fixed.
  const binding = fixing ? {} : publicationBindingFields(body);
  if (!binding)
    return Response.json({ error: "invalid-fields" }, { status: 400 });
  if (typeof body.projectText !== "string") {
    return Response.json({ error: "invalid-project" }, { status: 400 });
  }
  if (
    new TextEncoder().encode(body.projectText).length >
    GALLERY_MAX_PROJECT_BYTES
  ) {
    return Response.json({ error: "too-large" }, { status: 413 });
  }
  let project: CircuitProject;
  try {
    project = parseProject(body.projectText);
  } catch {
    return Response.json({ error: "invalid-project" }, { status: 400 });
  }
  const cover = coveringDrafting(project);
  if (cover) return cover;
  const grant = confirmed(body, user, id, fixing);
  if (!grant) return refused(body, user);
  if (restricted(project, body.publicSimulation === true))
    return Response.json({ error: "private-source" }, { status: 400 });
  const projectResolver = createProjectSymbolResolver(project, builtInSymbols);
  project.name = name;
  // Storage preserves its current testbench for non-readers, even if its
  // owner saves a newer one while this drawing's preview is rendering.
  const preserveTestbench = !readsTestbench(user, {
    ownerUserId: existing.payload.ownerUserId,
    author: existing.payload.entry?.author,
  });
  if (preserveTestbench && body.publicSimulation !== undefined)
    return Response.json({ error: "forbidden" }, { status: 403 });
  if (preserveTestbench) project.simulationFolders = [];
  const stored = storedProject(serializeCompactProject(project));
  const report = await authorEvidence(
    body.authorReport,
    project,
    body.publicSimulation === true && owner && !preserveTestbench,
  );
  if (report === null)
    return Response.json({ error: "stale-evidence" }, { status: 409 });
  const before = existing.payload;
  const share =
    body.publicSimulation === true ||
    (owner &&
      body.publicSimulation === undefined &&
      before.entry?.publicSimulation === true &&
      !!before.testbench &&
      before.testbench === stored.testbench &&
      !restricted(project, true));
  const retained =
    owner &&
    before.simulationCheck &&
    before.entry?.publicSimulation &&
    share &&
    before.projectText &&
    before.testbench &&
    (before.testbench !== stored.testbench ||
      before.projectText !== stored.projectText)
      ? await retainedCheck(
          withTestbench(before.projectText, before.testbench),
          project,
          before.simulationCheck,
        )
      : undefined;
  // Every republication re-answers this; the badge follows the drawing.
  const netlistable = designExtractsNetlist(project) ? 1 : 0;
  // A fix keeps the entry's tags as they are; anyone else writes them.
  const tags = fixing ? null : canonicalGalleryTags(body.tags);
  const { status, payload } = await callGallery(env, "replace-entry", {
    ...binding,
    grant,
    report,
    ...(retained
      ? {
          retained,
          priorCheck: JSON.stringify(before.simulationCheck),
          priorProject: before.projectText,
          priorTestbench: before.testbench,
        }
      : {}),
    expectedPublicationFingerprint: body.expectedPublicationFingerprint,
    sourceReceipts: body.sourceReceipts,
    userId: user.id,
    editorName: user.displayName,
    // Anyone but the owner changing the drawing is its fixer.
    ...(owner || takingOver ? {} : { fixKind: "edit" }),
    id,
    at: new Date().toISOString(),
    name,
    author,
    description,
    projectText: stored.projectText,
    testbench: stored.testbench,
    svgText: await renderPreview(project, projectResolver),
    preserveTestbench,
    publicSimulation: preserveTestbench ? undefined : share,
    schemaVersion: CURRENT_PROJECT_FILE_VERSION,
    netlistable,
    componentCount: galleryComponentCount(project),
    tags: wrapTags(tags?.tags ?? sanitizeGalleryTags(current?.tags)),
    // Absent leaves the stored mark as it is; an AI account's entry always
    // keeps it, whoever updates it.
    ...(takingOver || isAiSeatEntry(existing.payload.ownerUserId, author)
      ? { aiGenerated: true }
      : aiGenerated === undefined
        ? {}
        : { aiGenerated }),
    ...(takingOver ? { ownerUserId: user.id } : {}),
    ...(parentEntryIdUpdate !== undefined
      ? { parentEntryId: parentEntryIdUpdate }
      : {}),
  });
  return Response.json(
    status === 200
      ? {
          ...(payload as object),
          ...(takingOver ? { ownerUserId: user.id, author } : {}),
          ...(tags ? { tagResolutions: tags.resolutions } : {}),
        }
      : payload,
    { status },
  );
}

/** A publisher's quota and submissions, and an entry's version history. */
export async function routeGalleryPublishing(
  request: Request,
  env: GalleryEnv,
  segments: readonly string[],
): Promise<Response | null> {
  if (
    segments.length === 2 &&
    segments[1] === "copy" &&
    request.method === "POST"
  ) {
    if (!hasBearer(request) && !sameOrigin(request))
      return Response.json({ error: "forbidden" }, { status: 403 });
    const user = hasBearer(request)
      ? await ownerTokenUserOf(request, env)
      : await sessionUserOf(request, env);
    if (!user) return Response.json({ error: "unauthorized" }, { status: 401 });
    const input = (await request.json().catch(() => null)) as {
      kind?: unknown;
      revisionId?: unknown;
      versionId?: unknown;
    } | null;
    const { status, payload } = await callGallery(env, "copy-entry", {
      userId: user.id,
      id: segments[0],
      kind: input?.kind,
      revisionId: input?.revisionId,
      versionId: input?.versionId,
    });
    return Response.json(payload, {
      status,
      headers: { "cache-control": "no-store" },
    });
  }
  if (
    segments.length === 3 &&
    segments[1] === "revisions" &&
    request.method === "GET"
  ) {
    const { status, payload } = await callGallery(env, "read-revision", {
      id: segments[0],
      revisionId: segments[2],
      origin: new URL(request.url).origin,
    });
    return Response.json(payload, {
      status,
      headers: { "cache-control": "no-store" },
    });
  }
  // Anyone reads the version history of a public circuit.
  const publicHistory = (access: { status: string | null }) =>
    access.status === "public";
  // What a signed-in publisher may still publish today, before they fill in
  // a form the quota would refuse (#1417).
  if (
    segments.length === 1 &&
    segments[0] === "quota" &&
    request.method === "GET"
  ) {
    const user = await sessionUserOf(request, env);
    if (!user) {
      return Response.json({ error: "unauthorized" }, { status: 401 });
    }
    const now = new Date();
    const { payload } = await callGallery<{ used: number }>(env, "quota", {
      ownerUserId: user.id,
      day: now.toISOString().slice(0, 10),
    });
    const used = payload.used ?? 0;
    const limit = dailySubmissionLimit(user);
    return Response.json(
      {
        limit,
        used,
        remaining: Math.max(0, limit - used),
        // The day is the UTC calendar day a submission is counted in.
        resetsAt: new Date(
          Date.UTC(
            now.getUTCFullYear(),
            now.getUTCMonth(),
            now.getUTCDate() + 1,
          ),
        ).toISOString(),
        exempt: user.isAdmin === true || user.role === "moderator",
        // Whether this account may fix drawings not its own.
        fixes: await fixAccess(env, user),
      },
      { headers: { "cache-control": "no-store" } },
    );
  }
  // The Gallery's statistics, for anyone: the community's, the reference
  // datasets' or all (`source`, all by default).
  if (
    segments.length === 1 &&
    segments[0] === "stats" &&
    request.method === "GET"
  ) {
    const { status, payload } = await galleryStatsOf(
      env,
      galleryStatsSourceOf(new URL(request.url).searchParams.get("source")),
    );
    return Response.json(payload, {
      status,
      headers: { "cache-control": "no-store" },
    });
  }
  // The account's own statistics: its public circuits, each with its part
  // and transistor counts, its distributions and its place among authors.
  // The Owner reads anyone's on the Data tab.
  if (
    segments.length === 2 &&
    segments[0] === "mine" &&
    segments[1] === "stats" &&
    request.method === "GET"
  ) {
    const user = await sessionUserOf(request, env);
    if (!user) {
      return Response.json({ error: "unauthorized" }, { status: 401 });
    }
    const { payload } = await callGallery(env, "circuit-stats", {
      author: user.id,
    });
    return Response.json(payload, { headers: { "cache-control": "no-store" } });
  }
  if (
    segments.length === 1 &&
    segments[0] === "mine" &&
    request.method === "GET"
  ) {
    const user = await sessionUserOf(request, env);
    if (!user) {
      return Response.json({ error: "unauthorized" }, { status: 401 });
    }
    // `scope=ai-seats`: every AI account's entries, rejected ones with their
    // reasons, for an AI account to redo and take over (#1540). A person's
    // entries never appear there, and only an AI account may ask.
    const params = new URL(request.url).searchParams;
    const scope = params.get("scope");
    if (scope !== null && scope !== "ai-seats")
      return Response.json({ error: "invalid-scope" }, { status: 400 });
    if (scope && !aiSeatOf(user))
      return Response.json({ error: "ai-accounts-only" }, { status: 403 });
    const { status, payload } = await callGallery(
      env,
      scope ? "ai-seat-entries" : "mine",
      scope
        ? Object.fromEntries(
            ["limit", "cursor", "status"].flatMap((key) =>
              params.has(key) ? [[key, params.get(key)]] : [],
            ),
          )
        : { ownerUserId: user.id },
    );
    return Response.json(payload, {
      status,
      headers: { "cache-control": "no-store" },
    });
  }
  if (
    segments.length === 2 &&
    segments[1] === "versions" &&
    request.method === "GET"
  ) {
    const access = await entryManager(request, env, segments[0]!);
    if (!access.found) {
      return Response.json({ error: "not-found" }, { status: 404 });
    }
    if (!access.reviewer && !access.reads && !publicHistory(access)) {
      return Response.json({ error: "unauthorized" }, { status: 401 });
    }
    const { status, payload } = await callGallery(env, "versions", {
      entryId: segments[0],
    });
    return Response.json(payload, {
      status,
      headers: { "cache-control": "no-store" },
    });
  }
  if (
    segments.length === 4 &&
    segments[1] === "versions" &&
    segments[3] === "project" &&
    request.method === "GET"
  ) {
    const headers = { "cache-control": "no-store" };
    const access = await entryManager(request, env, segments[0]!);
    if (
      !access.found ||
      (!access.reviewer && !access.reads && !publicHistory(access))
    ) {
      return Response.json({ error: "not-found" }, { status: 404, headers });
    }
    const { status, payload } = await callGallery<{
      rights?: unknown;
      projectText?: string;
      testbench?: string | null;
    }>(env, "version", { entryId: segments[0], versionId: segments[2] });
    if (status !== 200 || !payload.projectText) {
      return Response.json({ error: "not-found" }, { status: 404, headers });
    }
    // The version's testbench by the entry's rule (#1545).
    return Response.json(
      {
        rights: payload.rights ?? galleryRights(segments[0] ?? ""),
        projectText: access.testbench
          ? withTestbench(payload.projectText, payload.testbench)
          : withoutTestbench(payload.projectText),
      },
      { headers },
    );
  }
  if (
    segments.length === 4 &&
    segments[1] === "versions" &&
    segments[3] === "preview.svg" &&
    request.method === "GET"
  ) {
    const access = await entryManager(request, env, segments[0]!);
    if (
      !access.found ||
      (!access.reviewer && !access.reads && !publicHistory(access))
    ) {
      return Response.json({ error: "not-found" }, { status: 404 });
    }
    const { status, payload } = await callGallery<{
      svgText?: string;
      projectText?: string;
    }>(env, "version", { entryId: segments[0], versionId: segments[2] });
    if (status !== 200 || !payload.svgText) {
      return Response.json({ error: "not-found" }, { status: 404 });
    }
    return new Response(
      await recoverFormulaPreview(payload.svgText, payload.projectText),
      {
        headers: {
          "content-type": "image/svg+xml",
          "cache-control": "no-store",
          "content-security-policy":
            "default-src 'none'; style-src 'unsafe-inline'",
        },
      },
    );
  }
  if (
    segments.length === 4 &&
    segments[1] === "versions" &&
    segments[3] === "restore" &&
    request.method === "POST"
  ) {
    if (!sameOrigin(request)) {
      return Response.json({ error: "forbidden" }, { status: 403 });
    }
    const access = await entryManager(request, env, segments[0]!);
    if (!access.found) {
      return Response.json({ error: "not-found" }, { status: 404 });
    }
    if (!access.reviewer && !access.owner) {
      return Response.json({ error: "unauthorized" }, { status: 401 });
    }
    const { status, payload } = await callGallery(env, "restore-version", {
      entryId: segments[0],
      versionId: segments[2],
      at: new Date().toISOString(),
    });
    return Response.json(payload, { status });
  }
  return null;
}
