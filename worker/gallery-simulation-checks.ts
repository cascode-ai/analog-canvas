// Who sees a circuit's simulation check, and the Owner's routes that read
// and record local checks (#1545; scripts/gallery-sim-verify.mjs).

import { parseProject } from "@icm/project-protocol";
import {
  formatSimulationSpec,
  parseSimulationSpecAnnotation,
  judgeLimit,
  ProjectInputIdentity,
  CheckExecutionSchema,
  simulationCheckFolderName,
  simulationCheckVerdict,
  type SimulationCheck,
  type SimulationCheckFolder,
} from "@icm/simulation-service";
import { sessionUserOf } from "./auth";
import { ownerToolRefusal } from "./gallery-datasets";
import {
  callGallery,
  readsPublishedSimulation,
  readsTestbench,
} from "./gallery-requests";
import { isRecord, type GalleryEnv } from "./gallery-store";
import { sameOrigin } from "./same-origin";
import { hostedSimulationRetiredResponse } from "./simulation-control-do";

/** How far ahead of the server's clock a local check's time may be. */
const MAX_CLOCK_SKEW_MS = 10 * 60_000;

function noStore(value: unknown, status = 200): Response {
  return Response.json(value, {
    status,
    headers: { "cache-control": "no-store" },
  });
}

const SHA256 = /^[0-9a-f]{64}$/u;

function text(value: unknown, limit: number): value is string {
  return typeof value === "string" && value.length <= limit;
}

function optionalText(value: unknown, limit: number): boolean {
  return value === undefined || text(value, limit);
}

/** One folder of a local check as the shared judgment makes it, or null. */
function checkFolder(value: unknown): SimulationCheckFolder | null {
  if (!isRecord(value)) return null;
  const { name, status, code, message, simulator, profileId, specs } = value;
  if (
    Object.keys(value).some(
      (k) =>
        ![
          "name",
          "status",
          "code",
          "message",
          "simulator",
          "profileId",
          "specs",
          "execution",
        ].includes(k),
    ) ||
    !CheckExecutionSchema.optional().safeParse(value.execution).success ||
    !text(name, 80) ||
    (status !== "pass" && status !== "fail" && status !== "error") ||
    !optionalText(code, 120) ||
    !optionalText(message, 300) ||
    !optionalText(simulator, 120) ||
    !optionalText(profileId, 120) ||
    !Array.isArray(specs) ||
    specs.length > 24 ||
    !specs.every(
      (spec) =>
        isRecord(spec) &&
        !Object.keys(spec).some(
          (k) =>
            ![
              "name",
              "expected",
              "value",
              "unit",
              "judgment",
              "reason",
            ].includes(k),
        ) &&
        !(spec.value === null && spec.judgment === "pass") &&
        text(spec.name, 80) &&
        text(spec.expected, 300) &&
        (spec.value === null ||
          (typeof spec.value === "number" && Number.isFinite(spec.value))) &&
        text(spec.unit, 24) &&
        text(spec.judgment, 40) &&
        optionalText(spec.reason, 80),
    )
  )
    return null;
  // A folder passes with no reason and every Spec it states met; else it
  // says why.
  const passed = specs.every((spec) => spec.judgment === "pass");
  if (status === "pass" ? code !== undefined || !passed : code === undefined)
    return null;
  return value as unknown as SimulationCheckFolder;
}

/** Restore only proven threshold changes before comparing the full compiled input. */
export async function retainedCheck(
  previous: string | ReturnType<typeof parseProject>,
  next: ReturnType<typeof parseProject>,
  check: SimulationCheck,
) {
  try {
    const before =
      typeof previous === "string" ? parseProject(previous) : previous;
    const restored = structuredClone(next);
    const left = new ProjectInputIdentity(),
      right = new ProjectInputIdentity();
    const retained = structuredClone(check);
    if (
      !before.simulationFolders.length ||
      before.simulationFolders.length !== restored.simulationFolders.length
    )
      return;
    let revised = false;
    for (const [index, folder] of before.simulationFolders.entries()) {
      const other = restored.simulationFolders[index];
      if (other?.id !== folder.id || other.name !== folder.name) return;
      const summary = check.folderId
        ? check.folderId === folder.id
          ? retained.folders[0]
          : undefined
        : retained.folders[index];
      for (const file of other.input.files) {
        const prior = folder.input.files.find((f) => f.path === file.path);
        if (!prior || prior.text === file.text) continue;
        if (
          !summary ||
          summary.status === "error" ||
          summary.execution?.measurements?.some(
            (row) => row.value === null || row.reason !== "no-spec",
          )
        )
          return;
        const lines = prior.text.split("\n"),
          updated = file.text.split("\n");
        if (lines.length !== updated.length) return;
        for (const [i, line] of lines.entries()) {
          const current = updated[i]!;
          if (current === line) continue;
          if (![current, line].every((text) => /^\s*\*\s*@spec\b/iu.test(text)))
            return;
          const { expected: old, ...a } = parseSimulationSpecAnnotation(line);
          const { expected, ...b } = parseSimulationSpecAnnotation(current);
          if (
            !old ||
            !expected ||
            a.problems.length ||
            JSON.stringify(a) !== JSON.stringify(b)
          )
            return;
          let matched = false;
          for (const row of summary.specs) {
            if (
              row.value === null ||
              !["pass", "failed"].includes(row.judgment)
            )
              return;
            if (row.name !== a.name || row.unit !== a.unit) continue;
            if (
              (row.revised?.expected ?? row.expected) !==
              formatSimulationSpec(old)
            )
              return;
            const { judgment } = judgeLimit(row.value, expected);
            if (judgment !== "pass" && judgment !== "failed") return;
            row.revised = {
              expected: formatSimulationSpec(expected),
              judgment,
            };
            matched = true;
          }
          if (!matched) return;
          revised = true;
        }
        file.text = prior.text;
      }
      const revision = await left.read(before, folder.id);
      if (!revision || revision !== (await right.read(restored, folder.id)))
        return;
    }
    if (revised) retained.rule = 0;
    retained.applicability =
      revised || check.applicability === "reassessed"
        ? "reassessed"
        : "equivalent";
    return retained;
  } catch {
    return;
  }
}

/** The publication itself supplies authority and the input. Rule zero never earns Sim. */
export async function authorEvidence(
  value: unknown,
  project: ReturnType<typeof parseProject>,
  shared: boolean,
) {
  if (value === undefined) return undefined;
  if (
    !shared ||
    !isRecord(value) ||
    Object.keys(value).some(
      (key) =>
        ![
          "folderId",
          "inputRevision",
          "folder",
          "checkedAt",
          "capturedLimits",
        ].includes(key),
    )
  )
    return null;
  const target = project.simulationFolders.find((f) => f.id === value.folderId);
  const folder = checkFolder(value.folder);
  if (
    !target ||
    !folder?.execution ||
    folder.message !== undefined ||
    folder.name !== simulationCheckFolderName(target.name) ||
    typeof value.checkedAt !== "string" ||
    !Number.isFinite(Date.parse(value.checkedAt)) ||
    Date.parse(value.checkedAt) > Date.now() + MAX_CLOCK_SKEW_MS
  )
    return null;
  const original =
    value.capturedLimits === undefined ? project : structuredClone(project);
  if (original !== project) {
    if (
      !Array.isArray(value.capturedLimits) ||
      !value.capturedLimits.length ||
      value.capturedLimits.length > 24
    )
      return null;
    const saved = original.simulationFolders.find((f) => f.id === target.id)!;
    for (const source of value.capturedLimits) {
      if (
        !isRecord(source) ||
        typeof source.line !== "number" ||
        !Number.isSafeInteger(source.line) ||
        !text(source.text, 1024) ||
        !/^\s*\*\s*@spec\b/iu.test(source.text) ||
        /[\r\n]/u.test(source.text)
      )
        return null;
      const file = saved.input.files.find((f) => f.path === source.path);
      if (!file) return null;
      const lines = file.text.split("\n");
      const index = source.line - 1;
      if (!lines[index]) return null;
      lines[index] = source.text + (lines[index]!.endsWith("\r") ? "\r" : "");
      file.text = lines.join("\n");
    }
  }
  const inputRevision = await new ProjectInputIdentity().read(
    original,
    target.id,
  );
  if (!inputRevision || inputRevision !== value.inputRevision) return null;
  const check = {
    ...simulationCheckVerdict(
      [folder],
      1,
      new Date(value.checkedAt).toISOString(),
    ),
    rule: 0,
    origin: "author" as const,
    folderId: target.id,
    inputRevision,
  };
  if (original === project) return check;
  const revised = await retainedCheck(original, project, check);
  return revised?.applicability === "reassessed" ? revised : null;
}

/**
 * The verdict a local check reports, made again from its folders by the
 * rule the hosted check judges by, or why it cannot stand: the folders must
 * be the testbench's own, in order, each passing until the one that ends the
 * check, and the status the folders give.
 */
function localVerdict(
  body: Record<string, unknown>,
  projectText: string,
  now: number,
): SimulationCheck | string {
  const checkedAt = Date.parse(String(body.checkedAt));
  if (
    typeof body.checkedAt !== "string" ||
    !Number.isFinite(checkedAt) ||
    checkedAt > now + MAX_CLOCK_SKEW_MS
  )
    return "invalid-fields";
  if (!Array.isArray(body.folders) || body.folders.length === 0)
    return "invalid-fields";
  const folders = body.folders.map(checkFolder);
  if (folders.some((folder) => folder === null)) return "invalid-fields";
  const checked = folders as SimulationCheckFolder[];
  let testbench: string[];
  try {
    testbench = parseProject(projectText).simulationFolders.map(
      (folder) => folder.name,
    );
  } catch {
    return "project-unreadable";
  }
  const last = checked.length - 1;
  if (
    checked.length > testbench.length ||
    checked.some(
      (folder, index) =>
        folder.name !== simulationCheckFolderName(testbench[index]!) ||
        (index < last && folder.status !== "pass"),
    ) ||
    (checked[last]!.status === "pass" && checked.length !== testbench.length)
  )
    return "folders-mismatch";
  const verdict = simulationCheckVerdict(
    checked,
    testbench.length,
    new Date(checkedAt).toISOString(),
  );
  if (verdict.status !== body.status) return "inconsistent-verdict";
  return { ...verdict, origin: "local" };
}

/**
 * Validate and persist a local simulation check verdict against the entry's
 * current writer-owned digests. Shared by direct single-region routes and
 * writer-routed cross-region maintenance commands (#2610).
 */
export async function recordLocalSimulationCheckPayload(
  env: GalleryEnv,
  id: string,
  body: Record<string, unknown> | null,
): Promise<Response> {
  const current = await callGallery<{
    error?: string;
    projectText?: string;
    projectDigest?: string;
    testbenchDigest?: string | null;
  }>(env, "simulation-check-input", { id });
  if (current.status !== 200) return noStore(current.payload, current.status);
  if (
    !body ||
    !text(body.projectDigest, 64) ||
    !SHA256.test(body.projectDigest) ||
    !text(body.testbenchDigest, 64) ||
    !SHA256.test(body.testbenchDigest)
  )
    return noStore({ error: "invalid-fields" }, 400);
  if (current.payload.testbenchDigest === null)
    return noStore({ error: "no-testbench" }, 409);
  if (
    body.projectDigest !== current.payload.projectDigest ||
    body.testbenchDigest !== current.payload.testbenchDigest
  )
    return noStore({ error: "stale-content" }, 409);
  const check = localVerdict(
    body,
    current.payload.projectText ?? "",
    Date.now(),
  );
  if (typeof check === "string")
    return noStore(
      { error: check },
      check === "project-unreadable" ? 409 : 400,
    );
  check.projectDigest = body.projectDigest;
  check.testbenchDigest = body.testbenchDigest;
  // The store compares the digests again as it writes, so an edit since
  // the read above refuses the verdict too.
  const { status, payload } = await callGallery(
    env,
    "simulation-check-record-local",
    {
      id,
      projectDigest: body.projectDigest,
      testbenchDigest: body.testbenchDigest,
      check,
    },
  );
  return status === 200
    ? noStore({ recorded: true, check })
    : noStore(payload, status);
}

/**
 * The Owner's local check (#1545), by Owner token or the Owner's session:
 * `GET /api/gallery/simulation-checks/inputs` lists the entries to check,
 * `GET /api/gallery/<id>/simulation-check/input` gives one entry's Project
 * Code with its testbench and their digests, and `POST
 * /api/gallery/<id>/simulation-check` records the verdict for those digests.
 */
async function routeLocalSimulationChecks(
  request: Request,
  env: GalleryEnv,
  segments: readonly string[],
): Promise<Response | null> {
  const inputs =
    segments.length === 2 &&
    segments[0] === "simulation-checks" &&
    segments[1] === "inputs";
  const input =
    segments.length === 3 &&
    segments[1] === "simulation-check" &&
    segments[2] === "input";
  const record =
    segments.length === 2 &&
    segments[1] === "simulation-check" &&
    request.method === "POST";
  if (!inputs && !input && !record) return null;
  if ((inputs || input) && request.method !== "GET")
    return noStore({ error: "method-not-allowed" }, 405);
  const owner = await ownerToolRefusal(request, env);
  if (owner instanceof Response) return owner;
  if (inputs) {
    const { payload } = await callGallery(env, "simulation-check-inputs", {});
    return noStore(payload);
  }
  const id = segments[0]!;
  if (input) {
    const current = await callGallery(env, "simulation-check-input", { id });
    return noStore(current.payload, current.status);
  }
  const body = (await request.json().catch(() => null)) as Record<
    string,
    unknown
  > | null;
  return recordLocalSimulationCheckPayload(env, id, body);
}

/**
 * `GET /api/gallery/simulation-checks` reads the latest recorded verdicts
 * (Owner accounts only). `POST /api/gallery/simulation-checks` is retired now
 * that hosted simulation servers are gone; use the Owner's local check routes
 * (`routeLocalSimulationChecks` + `scripts/gallery-sim-verify.mjs --apply`).
 * `GET /api/gallery/<id>/simulation-check` gives one entry's verdict to a
 * reader of its testbench.
 */
export async function routeSimulationChecks(
  request: Request,
  env: GalleryEnv,
  segments: readonly string[],
): Promise<Response | null> {
  const local = await routeLocalSimulationChecks(request, env, segments);
  if (local) return local;
  if (segments.length === 1 && segments[0] === "simulation-checks") {
    if (request.method !== "GET" && request.method !== "POST")
      return noStore({ error: "method-not-allowed" }, 405);
    if (request.method === "POST" && !sameOrigin(request))
      return noStore({ error: "forbidden" }, 403);
    const user = await sessionUserOf(request, env);
    if (!user) return noStore({ error: "unauthorized" }, 401);
    if (!user.isOwner) return noStore({ error: "owner-only" }, 403);
    if (request.method === "GET") {
      const { payload } = await callGallery(
        env,
        "simulation-checks-progress",
        {},
      );
      return noStore(payload);
    }
    return hostedSimulationRetiredResponse(
      "Hosted Gallery simulation checks have been retired. Run scripts/gallery-sim-verify.mjs --apply locally instead.",
    );
  }
  if (
    segments.length === 2 &&
    segments[1] === "simulation-check" &&
    request.method === "GET"
  ) {
    const { status, payload } = await callGallery<{
      status?: string;
      entry?: { author?: string; publicSimulation?: boolean };
      ownerUserId?: string | null;
      simulationCheck?: SimulationCheck | null;
      simulationCheckWaiting?: boolean;
    }>(env, "any-entry", { id: segments[0] });
    const viewer = await sessionUserOf(request, env);
    if (
      status !== 200 ||
      !(
        readsPublishedSimulation(payload.status, payload.entry) ||
        readsTestbench(viewer, {
          ownerUserId: payload.ownerUserId,
          author: payload.entry?.author,
        })
      )
    )
      return noStore({ error: "not-found" }, 404);
    return noStore({
      check: payload.simulationCheck ?? null,
      waiting: payload.simulationCheckWaiting === true,
    });
  }
  return null;
}
