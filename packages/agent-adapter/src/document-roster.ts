/**
 * A Project's Cell IDs as an Agent session lists them. The first is the Cell
 * a call without `documentId` works in: the one open in the editor, else the
 * top Cell. The order carries it, so every adapter release reads it alike.
 */
export function agentDocumentRoster(
  project: {
    topDocumentId: string;
    documents: readonly { id: string }[];
  },
  openDocumentId?: string,
): string[] {
  const ids = project.documents.map((document) => document.id);
  const first = [openDocumentId, project.topDocumentId].find(
    (id) => id !== undefined && ids.includes(id),
  );
  return first === undefined
    ? ids
    : [first, ...ids.filter((id) => id !== first)];
}
