import { createHash } from "node:crypto";
import { createDesignNetlistExport, designExtractsNetlist } from "@icm/netlist";
import { parseProject } from "@icm/project-protocol";

import { exerciseGalleryEntry } from "./gallery-entry";

export type CheckGroup = "load" | "netlist" | "insert";

export interface Drawing {
  id: string;
  name: string;
  project_text: string;
}

export interface Measurement {
  id: string;
  name: string;
  checks: Record<string, string>;
  netlistHash?: string;
  netlistMark?: boolean;
  insertOutcome?: "inserted" | "new-tab" | "opened-empty" | "failed";
  adoptedGrid?: number;
}

function failure(error: unknown): string {
  return (
    (error instanceof Error ? error.message : String(error))
      .replace(/\s+/gu, " ")
      .trim()
      .slice(0, 240) || "check failed"
  );
}

export async function measureGalleryDrawing(
  drawing: Drawing,
  groups: Set<CheckGroup>,
): Promise<Measurement> {
  const entry: Measurement = { id: drawing.id, name: drawing.name, checks: {} };
  if (groups.has("insert")) {
    const { open, insert } = await exerciseGalleryEntry(drawing.project_text);
    entry.checks.open = open.status === "failed" ? failure(open.message) : "ok";
    entry.checks.insert =
      insert.status === "failed" ? failure(insert.message) : "ok";
    entry.insertOutcome = insert.status;
    if (insert.status !== "failed" && insert.adoptedGrid)
      entry.adoptedGrid = insert.adoptedGrid;
  }
  if (!groups.has("load") && !groups.has("netlist")) return entry;

  let project: ReturnType<typeof parseProject>;
  try {
    project = parseProject(drawing.project_text);
    entry.checks.load = "ok";
  } catch (error) {
    entry.checks.load = failure(error);
    return entry;
  }
  if (!groups.has("netlist")) return entry;

  try {
    const result = createDesignNetlistExport(project, { format: "spice" });
    if (result.status === "ready") {
      entry.netlistHash = createHash("sha256")
        .update(result.file.text)
        .digest("hex");
      entry.checks.netlist = "ok";
    } else {
      const codes = [...new Set(result.diagnostics.map((item) => item.code))];
      entry.checks.netlist = "blocked: " + codes.sort().join(", ");
    }
  } catch (error) {
    entry.checks.netlist = failure(error);
  }
  try {
    entry.netlistMark = designExtractsNetlist(project);
    entry.checks.netlistMark = "ok";
  } catch (error) {
    entry.checks.netlistMark = failure(error);
  }
  return entry;
}
