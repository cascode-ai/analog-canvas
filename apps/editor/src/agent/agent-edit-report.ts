import type {
  AgentCircuitResponse,
  AgentFileResourceResponse,
  AgentProjectResourceResponse,
} from "@icm/agent-adapter";

/** The report beside a reply, naming the Project a request changed. */
export interface AgentEditReport {
  projectId: string;
}

/** An answered request whose family can change a Project. */
export type AgentAnsweredRequest =
  | { family: "circuit"; response: AgentCircuitResponse }
  | { family: "file"; response: AgentFileResourceResponse }
  | { family: "project"; response: AgentProjectResourceResponse };

/**
 * Whether an answered Agent request added, removed or modified an object or
 * Cell, read from what it did rather than from `applied`: reads, dry runs,
 * refusals, failures and requests that changed nothing are not edits
 * ([agent-edit-statistics](../../../../docs/specs/agent-edit-statistics.md)).
 */
function changedProject(answered: AgentAnsweredRequest): boolean {
  if (!answered.response.ok) return false;
  if (answered.family === "circuit") {
    const response = answered.response;
    return (
      response.operation === "transact" &&
      response.applied &&
      (response.diff.changedObjectIds.length > 0 ||
        (response.projectStructure?.changedDocumentIds.length ?? 0) > 0)
    );
  }
  // A staged Cell's import always commits a new copy of its Cells.
  if (answered.family === "file")
    return answered.response.operation === "import-cell";
  const { response } = answered;
  switch (response.operation) {
    case "replace-project-code":
    case "replace-netlist":
      return response.applied;
    case "insert-gallery-entry":
      return true;
    case "import-cell":
      return response.status === "imported";
    // Placing a library component; publishing one changes no drawing.
    case "components":
      return response.result.action === "insert";
    // The copy changes the Project it copies into, not the request's own.
    case "workspace":
      return response.result.action === "copy";
    // Reads, and Gallery entries that change no Project.
    case "list-cells":
    case "list-gallery":
    case "list-projects":
    case "publish-gallery-entry":
    case "post-gallery-feedback":
    case "read-gallery-entries":
    case "read-gallery-feedback":
    case "read-gallery-entry":
    case "read-gallery-revision":
    case "read-netlist":
    case "read-project-code":
    case "update-gallery-entry":
      return false;
  }
}

/** The report for an answered request on `projectId`, if it changed it. */
export function agentEditReport(
  answered: AgentAnsweredRequest,
  projectId: string,
): AgentEditReport | undefined {
  return changedProject(answered) ? { projectId } : undefined;
}
