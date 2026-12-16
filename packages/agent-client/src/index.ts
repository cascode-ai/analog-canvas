/**
 * Node-only Agent-side Helper over the four-operation Agent API (Agent rationale).
 * These modules import Node built-ins and are not part of any browser bundle.
 */
export {
  ConnectorStore,
  defaultConnectorFilePath,
  writeAtomically,
  type StoredConnectorCredential,
} from "./connector-store.js";
export { AgentSessionError } from "./errors.js";
export {
  AgentHttpClient,
  type AgentRelayOperation,
  type AgentRequestTiming,
  type AgentToolCall,
  type AgentToolText,
  type ClaimSuccess,
} from "./http-client.js";
export { changedObjectIds, type CachedSnapshot } from "./snapshot-cache.js";
export { AgentSessionClient } from "./session-client.js";
export { type ApplyActionsReport } from "./session-receipts.js";
/** @public An applied report's `placed` entries, named in declarations. */
export type { PlacedPart } from "./session-receipts.js";
export { AuthoringActionSchema } from "@icm/agent-adapter/authoring";
export { WorkspaceBindingStore } from "./workspace-binding-store.js";

/** Public paths on the connected Canvas origin. Always request the revision read. */
export function galleryDownloads(entry: {
  id: string;
  revisionId?: string | undefined;
}) {
  if (!entry.revisionId) return undefined;
  const path = "/api/gallery/" + encodeURIComponent(entry.id) + "?artifact=";
  const revision = "&revisionId=" + encodeURIComponent(entry.revisionId);
  return { project: path + "project" + revision, zip: path + "zip" + revision };
}
