import { createId, type CircuitProject } from "@icm/model";
import { parseProject } from "@icm/project-protocol";

import { copyGalleryEntry, rememberCopy } from "../gallery-lineage";
const versionOrigins = new WeakMap<
  CircuitProject,
  { entryId: string; revisionId: string; versionId: string }
>();
export async function historicalBranch(
  project: CircuitProject,
  versionNo: number,
) {
  const branch = branchGalleryVersion(project, versionNo);
  const origin = versionOrigins.get(project);
  if (origin) {
    const copy = await copyGalleryEntry(
      origin.entryId,
      origin.revisionId,
      "branch",
      fetch,
      origin.versionId,
    ).catch(() => null);
    if (copy) rememberCopy(branch, copy.receipt, "branch");
  }
  return branch;
}
export async function loadGalleryVersionProject(
  entryId: string,
  versionId?: string,
  fetchLike: typeof fetch = fetch,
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
    rights?: { revision?: string };
  };
  if (typeof payload.projectText !== "string")
    throw new Error("This snapshot does not contain a Project.");
  const project = parseProject(payload.projectText);
  if (versionId && payload.rights?.revision)
    versionOrigins.set(project, {
      entryId,
      versionId,
      revisionId: payload.rights.revision,
    });
  return project;
}

/** New persistence identity; all authored circuit/source/definition data stays intact. */
export function branchGalleryVersion(
  project: CircuitProject,
  versionNo: number,
): CircuitProject {
  return {
    ...structuredClone(project),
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
