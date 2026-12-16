import { createId, type CircuitProject } from "@icm/model";
import {
  branchPublicProject,
  copySharedTests,
  parseProject,
} from "@icm/project-protocol";

import { copyGalleryEntry, loadBranch, rememberCopy } from "../gallery-lineage";
export async function loadGalleryVersionProject(
  entryId: string,
  versionId?: string,
  fetchLike: typeof fetch = fetch,
  branchVersionNo?: number,
): Promise<CircuitProject> {
  const path = `/api/gallery/${encodeURIComponent(entryId)}${versionId ? `/versions/${encodeURIComponent(versionId)}/project` : ""}`;
  const response = await fetchLike(path, {
    credentials: "same-origin",
    cache: "no-store",
  });
  if (!response.ok)
    throw new Error(
      "This snapshot is unavailable. It may have expired, or you may need to sign in as its owner.",
    );
  const payload = (await response.json()) as {
    projectText?: unknown;
    rights?: {
      revision?: string;
      author?: string;
      scope?: string[];
      testbenches?: { author: string };
    };
  };
  if (typeof payload.projectText !== "string")
    throw new Error("This snapshot does not contain a Project.");
  const project = parseProject(payload.projectText);
  if (!branchVersionNo || !versionId) return project;
  const rights = payload.rights;
  const author =
    rights?.testbenches?.author ??
    (rights?.scope?.includes("testbenches") ? rights.author : undefined);
  const branch = branchGalleryVersion(
    project,
    branchVersionNo,
    entryId,
    versionId,
    author,
  );
  if (rights?.revision) {
    const copy = await copyGalleryEntry(
      entryId,
      rights.revision,
      "branch",
      fetchLike,
      versionId,
    ).catch(() => null);
    if (copy) rememberCopy(branch, copy.receipt, "branch");
  }
  return branch;
}

export async function branchPublicTest(
  entryId: string,
  params: URLSearchParams,
  fetchLike: typeof fetch = fetch,
) {
  const revision = params.get("revision"),
    folderId = params.get("folderId"),
    binding = params.get("binding");
  const response = await fetchLike(
    "/api/gallery/" + encodeURIComponent(entryId) + "?publicCard=1",
    { credentials: "omit", cache: "no-store" },
  );
  const result = response.ok ? await response.json() : null;
  if (
    !revision ||
    !folderId ||
    !binding ||
    result?.status !== "public" ||
    result.entry?.id !== entryId ||
    result.entry.revisionId !== revision ||
    !result.entry.publicSimulation ||
    result.measurement?.folderId !== folderId ||
    result.measurement.binding !== binding
  )
    throw new Error("This exact public test is unavailable or has changed.");
  const branch = branchPublicProject(
    parseProject(result.projectText),
    createId("project"),
    entryId,
    result.entry,
  );
  if (!branch.simulationFolders.some((f) => f.id === folderId))
    throw new Error("The saved test is missing.");
  const copy = await copyGalleryEntry(
    entryId,
    revision,
    "branch",
    fetchLike,
  ).catch(() => null);
  if (copy && copy.projectText === result.projectText)
    rememberCopy(branch, copy.receipt, "branch");
  return branch;
}

export async function branchSharedProject(
  entryId: string,
  fetchLike: typeof fetch = fetch,
) {
  const response = await fetchLike(
    "/api/gallery/" + encodeURIComponent(entryId),
    { credentials: "same-origin", cache: "no-store" },
  );
  if (!response.ok) throw new Error("Gallery source unavailable");
  const { projectText, entry } = await response.json();
  if (entry?.revisionId) {
    const branch = await loadBranch(entryId, entry.revisionId, fetchLike).catch(
      () => null,
    );
    if (branch) return branch;
  }
  return branchPublicProject(
    parseProject(projectText),
    createId("project"),
    entryId,
    entry,
  );
}

/** New persistence identity; all authored circuit/source/definition data stays intact. */
export function branchGalleryVersion(
  project: CircuitProject,
  versionNo: number,
  entryId?: string,
  revisionId?: string,
  author?: string,
): CircuitProject {
  return {
    ...(entryId
      ? copySharedTests(project, entryId, revisionId, author)
      : structuredClone(project)),
    id: createId("project"),
    name: `${project.name} · branch v${versionNo}`,
    structureRevision: 0,
  };
}

export function galleryVersionBranchUrl(
  entryId: string,
  versionId: string,
  versionNo: number,
): string {
  return `/editor?${new URLSearchParams({ history: entryId, version: versionId, versionNo: String(versionNo) })}`;
}
