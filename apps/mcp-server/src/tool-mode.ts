import type { OperationSession } from "./operation-session.js";

export type ToolMode = "web" | "cli" | "local";

export function toolMode(session: OperationSession): ToolMode {
  return session.localMode ? "local" : session.webTasks ? "web" : "cli";
}

// Only stable execution constraints belong here. Session grants, ownership,
// editor state and approval are checked at the resource on every call.
const WEBSITE_ONLY: Record<string, string> = {
  project_cells: "Cloud Projects and browser tabs",
  review_delivery: "Reviewing a delivery in its Canvas tab",
  gallery_circuits: "The Gallery",
  circuit_view: "A live editor view",
  simulation: "Simulation execution and results",
  simulation_run: "Simulation execution",
  simulation_results: "Run history and results",
  simulation_batch: "Batch execution",
  simulation_plot: "Registered result plots",
};

export function unavailableReason(
  mode: ToolMode,
  name: string,
  operation?: string,
): string | undefined {
  if (name === "open_canvas" && mode !== "web")
    return "Opening a browser task requires Web MCP. Use connect for an approved pairing or the current local Project.";
  if (mode !== "local") return;
  if (Object.hasOwn(WEBSITE_ONLY, name))
    return WEBSITE_ONLY[name] + " requires the website.";
  if (!operation) return;
  if (
    name === "import_file" &&
    ["open-local", "open", "request-approval"].includes(operation)
  )
    return "Opening a Project tab or requesting human approval requires the website. Stage the file, inspect it and import a Cell instead.";
  if (
    name === "user_components" &&
    !["authoring-read", "drafts", "delete-drafts"].includes(operation)
  )
    return "The component library and open authoring workspace require the website.";
  if (
    (name === "simulation_files" || name === "simulation_data") &&
    ["sync", "prepare-plot"].includes(operation)
  )
    return "Syncing or plotting registered runs requires the website.";
  if (name === "apply_actions" && operation === "focus")
    return "Focus requires a live view. Headless skips it in a mixed batch.";
}

export function toolDescription(
  mode: ToolMode,
  name: string,
  description: string,
) {
  if (mode === "cli") {
    switch (name) {
      case "disconnect":
        return "Revoke the paired browser session and forget its connector. To pair again use a fresh Claim.";
      case "review_delivery":
        return "Compare the imported netlist with the live drawing in the paired Canvas tab. Report unresolved Cells, differences and notes.";
      case "import_file":
        return "Use open-local with rootPath and entryPath to open a Project or netlist in the paired browser. Supply modelTypes for external model cards. Other actions stage, inspect or discard a candidate, import a Cell, open a new tab or request human approval for replacement.";
    }
  }
  if (mode !== "local") return description;
  switch (name) {
    case "connect":
      return "Read this local Project, Cell, revision and grants. No Claim, website or pairing is needed.";
    case "disconnect":
      return "Flush local changes and detach. The next call can reopen this Project in the same process.";
    case "user_components":
      return "Read local Project drafts or remove selected drafts. authoring-read has no open browser candidate. Library reads, publication and GUI authoring need the website.";
    case "import_file":
      return "Stage a Project or SPICE file, inspect or discard the candidate, or use import-cell to change the local Project. Opening tabs and asking for approval require the website.";
    case "simulation_folder":
      return "Manage Project folders locally. For create use template testbench. Profile discovery and hosted runs need the website.";
    case "simulation_data":
    case "simulation_files":
      return "Local files only. Registered run evidence, sync and plots require the website. Use simulation_source and simulation_edit for sources.";
    case "apply_actions":
      return description + " Headless skips focus in mixed batches.";
    default:
      return description;
  }
}
