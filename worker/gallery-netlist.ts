import { createDesignNetlistExport } from "@icm/netlist";
import type { CircuitProject } from "@icm/model";
import { parseProject } from "@icm/project-protocol";

/**
 * A stored Project's SPICE netlist, or why it cannot be written. `instances`
 * names each top-level device's first line (from 0), as the editor's
 * Project Code locates them, so a reader can find it in the drawing.
 * `diagnostics` carries the export's findings except its info notes, as the
 * netlist read pages report them, so one circuit's read misses nothing.
 */
export function spiceNetlistOf(input: string | CircuitProject):
  | {
      format: "spice";
      text: string;
      instances: { instanceId: string; line: number }[];
      diagnostics: { severity: string; code: string; message: string }[];
    }
  | { format: "spice"; blocked: string[] } {
  try {
    const project = typeof input === "string" ? parseProject(input) : input;
    const result = createDesignNetlistExport(project, {
      format: "spice",
      includeLocations: true,
    });
    if (result.status === "blocked")
      return {
        format: "spice",
        blocked: result.diagnostics
          .filter((diagnostic) => diagnostic.severity === "error")
          .map((diagnostic) => diagnostic.message),
      };
    const text = result.file.text;
    return {
      format: "spice",
      text,
      diagnostics: result.diagnostics
        .filter((diagnostic) => diagnostic.severity !== "info")
        .map(({ severity, code, message }) => ({ severity, code, message })),
      instances: result.locations.instances
        .filter((place) => place.documentId === project.topDocumentId)
        .map((place) => ({
          instanceId: place.instanceId,
          line: text.slice(0, place.startOffset).split("\n").length - 1,
        })),
    };
  } catch (error) {
    return {
      format: "spice",
      blocked: [error instanceof Error ? error.message : String(error)],
    };
  }
}
