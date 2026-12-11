import {
  isRnlNetlistSource,
  type CircuitProject,
  type SchematicDocument,
  type StableId,
} from "@icm/model";
import {
  createDesignNetlistExport,
  type DesignNetlistAnalysisOptions,
  type NetlistDiagnostic,
  type NetlistFileDescriptor,
  type NetlistFormat,
  type NetlistPortCase,
} from "@icm/netlist";
import type { WriteRequest } from "@rich-netlist/runtime";

import {
  rnlExportOps,
  type RnlExportDiagnostic,
  type RnlOp,
} from "./export-ops.js";
import { RNL_LANGUAGE_VERSION } from "./rnl-packages.js";
import { rnlBodyPortOrder } from "./symbol-map.js";

/**
 * The Cell the SPICE / SCS importer makes from a file's own cards, outside
 * every subcircuit. Printed as the top, it goes back to the file level with
 * its drawing, as the file it came from held it.
 */
export const FILE_LEVEL_CELL = "__flat__";

/**
 * What the rnl runtime's writer takes to write a drawing into its netlist
 * (its `WriteRequest.write`): the netlist as the SPICE+RNL or Spectre+RNL
 * format prints it, bodies in their RNL symbols' port order, and the edit
 * transaction's operations in the language 0.4, written as `author`
 * "analog-canvas" (the rnl standard, chapter 17). The writer spells every RNL statement; this editor
 * never does.
 */
export type RnlWriteRequest = Omit<WriteRequest["write"], "ops"> & {
  ops: RnlOp[];
};

export type RnlExport =
  | {
      status: "ready";
      request: RnlWriteRequest;
      /** The netlist file's kind: an RNL file is a netlist of the same dialect. */
      file: Pick<NetlistFileDescriptor, "mediaType" | "extension">;
      /** What the netlist printer found; the caller decides what blocks. */
      netlistDiagnostics: NetlistDiagnostic[];
      diagnostics: RnlExportDiagnostic[];
    }
  | {
      /** The netlist did not print, or RNL cannot draw part of it. */
      status: "blocked";
      netlistDiagnostics: NetlistDiagnostic[];
      diagnostics: RnlExportDiagnostic[];
    };

/**
 * The SPICE+RNL or Spectre+RNL export of a Project: its netlist, printed
 * with the RNL port order of the bodies the netlist writes itself, and the
 * operations that draw it as this editor does. An RNL error (a part turned by
 * 45°, a part with no RNL symbol) blocks it; warnings travel with the request.
 *
 * The netlist also prints the Cells the top does not call, so the file
 * carries every Cell's drawing; one the netlist cannot print stays out, and
 * the others are printed. A Cell the file does not carry is reported.
 */
export function createRnlExport(
  project: CircuitProject,
  options: Pick<
    DesignNetlistAnalysisOptions,
    "namingProfile" | "rootDocumentId" | "uncalledCells"
  > & { format: NetlistFormat; portCase?: NetlistPortCase },
): RnlExport {
  const root = project.documents.find(
    (document) =>
      document.id === (options.rootDocumentId ?? project.topDocumentId),
  );
  // A Project opened from an RNL file writes its file-level cards and global-0
  // subcircuits back in the shape the source held them; a Project authored in
  // Analog Canvas or imported from plain SPICE prints the Project's subcircuit
  // netlist with its VSS pin, matching SPICE and SCS.
  const rnlSource = (project.source?.files ?? []).some((file) =>
    isRnlNetlistSource(
      file.path,
      (file.originalContent ?? file.content)?.text ?? "",
    ),
  );
  const rootAsTopLevel =
    rnlSource &&
    !isImportedSubcircuit(project, root) &&
    root?.netlist?.name.toLowerCase() === FILE_LEVEL_CELL &&
    !root.netlist.terminals.length;
  const print = (uncalledCells: boolean, leaveOutCells: StableId[] = []) =>
    createDesignNetlistExport(project, {
      ...options,
      rootAsTopLevel,
      groundPin: rnlSource ? "as-read" : "pin",
      bodyPortOrder: rnlBodyPortOrder(project),
      includeIr: true,
      // An interchange file calls a library it does not carry, as its
      // source did (a foundry's PDK).
      callsWithoutBodies: true,
      uncalledCells,
      leaveOutCells,
    });
  // An uncalled Cell the netlist cannot print, such as one not finished,
  // stays out with what only it calls; the others are printed.
  const reached = reachedCells(project, options.rootDocumentId);
  const includeUncalledCells = options.uncalledCells ?? true;
  const leaveOut: StableId[] = [];
  let result = print(includeUncalledCells);
  while (includeUncalledCells && result.status !== "ready") {
    const blocking = [
      ...new Set(
        result.diagnostics.flatMap((item) =>
          item.severity === "error" &&
          item.documentId &&
          !reached.has(item.documentId) &&
          !leaveOut.includes(item.documentId)
            ? [item.documentId]
            : [],
        ),
      ),
    ];
    if (!blocking.length) {
      result = print(false);
      break;
    }
    leaveOut.push(...blocking);
    result = print(true, leaveOut);
  }
  // An uncalled Cell adds nothing the Cells the top reaches do not print: a
  // global net only it has (a testbench's VDD marker) would make a port of
  // the top that global, so the file then carries the reached Cells alone.
  if (
    result.status === "ready" &&
    result.ir?.cells.some(
      (cell) => cell.origin !== "generated-model" && !reached.has(cell.id),
    )
  ) {
    const reachedOnly = print(false);
    if (
      reachedOnly.status === "ready" &&
      result.ir.globals.some((name) => !reachedOnly.ir?.globals.includes(name))
    )
      result = reachedOnly;
  }
  if (result.status !== "ready")
    return {
      status: "blocked",
      netlistDiagnostics: result.diagnostics,
      diagnostics: [],
    };
  const { ops, diagnostics } = rnlExportOps(
    project,
    result.ir!,
    options.format,
    rootAsTopLevel,
    result.file.text,
  );
  const printed = new Set(result.ir!.cells.map((cell) => cell.id));
  const left = project.documents.filter(
    (document) =>
      (includeUncalledCells || reached.has(document.id)) &&
      !printed.has(document.id),
  );
  if (left.length) {
    const names = left.map(
      (document) => document.netlist?.name ?? document.name,
    );
    diagnostics.push({
      severity: "warning",
      code: "RNL_CELL_NOT_WRITTEN",
      message: `${left.length} Cells are not in the file, with their drawings: ${names.join(", ")}. A Cell the netlist cannot print stays out, with every Cell the top does not call`,
      documentId: options.rootDocumentId ?? project.topDocumentId,
      objectIds: left.map((document) => document.id),
    });
  }
  if (diagnostics.some((item) => item.severity === "error"))
    return {
      status: "blocked",
      netlistDiagnostics: result.diagnostics,
      diagnostics,
    };
  return {
    status: "ready",
    file: {
      mediaType: result.file.mediaType,
      extension: result.file.extension,
    },
    request: {
      language_version: RNL_LANGUAGE_VERSION,
      dialect: options.format,
      netlist: result.file.text,
      ops,
      author: "analog-canvas",
    },
    netlistDiagnostics: result.diagnostics,
    diagnostics,
  };
}

/** Whether the compiler bound this Document to a parsed `.subckt` / `subckt` block. */
function isImportedSubcircuit(
  project: CircuitProject,
  document: SchematicDocument | undefined,
): boolean {
  const ref = document?.sourceBinding?.sourceRef;
  if (!ref) return false;
  const file = project.source?.files.find((item) => item.id === ref.fileId);
  const text = (file?.originalContent ?? file?.content)?.text;
  if (!text) return false;
  return /^\s*(?:\.subckt|(?:inline\s+)?subckt)\b/iu.test(
    text.slice(ref.start.offset, ref.end.offset),
  );
}

/** The Cells the top reaches through its calls, itself among them. */
function reachedCells(
  project: CircuitProject,
  rootDocumentId: StableId = project.topDocumentId,
): Set<StableId> {
  const reached = new Set<StableId>();
  const visit = (documentId: StableId) => {
    if (reached.has(documentId)) return;
    reached.add(documentId);
    for (const instance of project.documents.find(
      (document) => document.id === documentId,
    )?.instances ?? []) {
      const binding = instance.netlist?.binding;
      if (binding?.kind === "subcircuit") visit(binding.childDocumentId);
    }
  };
  visit(rootDocumentId);
  return reached;
}
