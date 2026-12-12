import type { AgentSessionClient } from "@icm/agent-client";
import { z } from "zod";
import { searchSnapshot } from "./results.js";

export const SearchArgs = z.strictObject({
  scope: z.enum(["document", "project"]).optional(),
  documentId: z.string().min(1).optional(),
  refresh: z.boolean().optional(),
  query: z.string().min(1),
  kinds: z
    .array(
      z.enum([
        "instance",
        "net",
        "route",
        "junction",
        "annotation",
        "drafting",
        "property",
        "diagnostic",
      ]),
    )
    .optional(),
  limit: z.number().int().min(1).max(100).optional(),
});

/** The chosen Cell precedes the rest of the authorized Project index.
 * Read the next Snapshot only when its hits can still enter the prefix. */
export async function searchCircuit(
  client: AgentSessionClient,
  args: z.infer<typeof SearchArgs>,
) {
  const {
    scope = "document",
    documentId,
    query,
    kinds,
    limit = 20,
    refresh = false,
  } = args;
  const previous = client.cachedSnapshot(documentId);
  const first = await client.snapshot(documentId, { refresh });
  const {
    id: projectId,
    structureRevision,
    documents,
  } = first.snapshot.project;
  const { workspaceId, contextRevision } = client.readTarget;
  const order = [first.documentId];
  if (scope === "project") {
    const allowed = new Set((await client.status()).documentIds);
    for (const { id } of documents)
      if (id !== first.documentId && allowed.has(id)) order.push(id);
  }
  const hits = [];
  const checked = [];
  for (const id of order) {
    if (hits.length === limit) break;
    const cached =
      id === first.documentId ? previous : client.cachedSnapshot(id);
    const entry =
      id === first.documentId ? first : await client.snapshot(id, { refresh });
    if (
      entry.snapshot.project.id !== projectId ||
      entry.snapshot.project.structureRevision !== structureRevision ||
      client.readTarget.workspaceId !== workspaceId ||
      client.readTarget.contextRevision !== contextRevision
    ) {
      return {
        ok: false,
        error: {
          code: "STALE_REVISION",
          message:
            "Project or workspace changed during search. Confirm the target and search again with refresh:true.",
          recovery: "refresh",
        },
      };
    }
    checked.push({
      documentId: id,
      revision: entry.revision,
      fetchedAt: entry.fetchedAt,
      cached: entry === cached,
    });
    for (const hit of searchSnapshot(entry, query, kinds, limit - hits.length))
      hits.push({ ...hit, documentId: id });
  }
  return {
    query,
    scope,
    projectId,
    workspaceId,
    contextRevision,
    structureRevision,
    hits,
    coverage: {
      documents: order.length,
      checked,
      limit,
      limitReached: hits.length === limit,
      complete: hits.length < limit,
    },
  };
}
