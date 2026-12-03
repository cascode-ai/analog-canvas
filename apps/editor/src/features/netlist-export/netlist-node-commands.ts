import type { CircuitProject } from "@icm/model";
import type { PrintedNetlistNode } from "@icm/netlist";
import {
  planTerminalReconnect,
  type ProjectStructureEdit,
} from "@icm/edit-engine";
import type { SymbolResolver } from "@icm/symbols";

export function planNetlistNodeReconnect(
  project: CircuitProject,
  node: PrintedNetlistNode,
  targetNetId: string,
  resolver: SymbolResolver,
): ProjectStructureEdit[] | string {
  const document = project.documents.find(
    (cell) => cell.id === node.documentId,
  );
  if (!document || !node.endpoint)
    return "Select a current node with a known terminal.";
  const edits = planTerminalReconnect(
    document,
    node.endpoint,
    targetNetId,
    resolver,
  );
  return typeof edits === "string"
    ? edits
    : [
        {
          kind: "transact_document",
          documentId: document.id,
          expectedRevision: document.revision,
          edits,
        },
      ];
}
