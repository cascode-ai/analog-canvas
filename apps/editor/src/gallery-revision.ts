import type { AgentGalleryRevision } from "@icm/agent-adapter";

export type GalleryRevision = AgentGalleryRevision;

export function matchesGalleryRevision(
  result: GalleryRevision,
  entryId: string,
  revisionId: string,
): boolean {
  if (result.entryId !== entryId || result.revisionId !== revisionId)
    return false;
  const { status, rights, citation, projectText } = result;
  if (status === "current" || status === "previous") {
    return (
      rights?.mode === "open-circuit" &&
      rights.revision === revisionId &&
      rights.scope?.includes("drawing") === true &&
      !!citation?.text &&
      !!citation.bibtex &&
      new URL(citation.url).pathname === "/g/" + entryId + "/r/" + revisionId &&
      !!projectText
    );
  }
  return (
    (status === "restricted" ||
      status === "unconfirmed" ||
      status === "pruned") &&
    rights === undefined &&
    citation === undefined &&
    projectText === undefined
  );
}
