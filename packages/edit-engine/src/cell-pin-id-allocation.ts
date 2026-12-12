import { deriveStableId, type SchematicDocument } from "@icm/model";
import type { DocumentEdits } from "./cell-document-edits.js";

export function occupiedCellPinObjectIds(
  document: SchematicDocument,
  precedingEdits: readonly DocumentEdits[number][] = [],
): Set<string> {
  const occupied = new Set<string>([
    ...document.instances.map((item) => item.id),
    ...document.nets.map((item) => item.id),
    ...document.routes.map((item) => item.id),
    ...document.junctions.map((item) => item.id),
    ...document.noConnects.map((item) => item.id),
    ...document.annotations.map((item) => item.id),
    ...document.connectivityEvidence.map((item) => item.id),
    ...document.layoutGroups.map((item) => item.id),
    ...(document.instanceGroups?.map((item) => item.id) ?? []),
    ...(document.inductorCouplings?.map((item) => item.id) ?? []),
    ...document.constraints.map((item) => item.id),
    ...(document.drafting?.objects.map((item) => item.id) ?? []),
    ...(document.netlist?.terminals.flatMap((terminal) => [
      terminal.id,
      terminal.netId,
      ...(terminal.signal?.members.flatMap((member) => [
        member.id,
        member.netId,
      ]) ?? []),
    ]) ?? []),
  ]);
  for (const edit of precedingEdits) {
    if (edit.kind === "add_instance") occupied.add(edit.instance.id);
    else if (edit.kind === "connect_endpoints" && edit.newNetId)
      occupied.add(edit.newNetId);
    else if (edit.kind === "add_cell_terminal") {
      occupied.add(edit.terminal.id);
      occupied.add(edit.terminal.netId);
      for (const member of edit.terminal.signal?.members ?? []) {
        occupied.add(member.id);
        occupied.add(member.netId);
      }
    } else if (edit.kind === "upsert_schematic_annotation")
      occupied.add(edit.annotation.id);
    else if (edit.kind === "upsert_connectivity_evidence")
      occupied.add(edit.evidence.id);
  }
  return occupied;
}

export function freeDerivedCellPinId(
  occupied: Set<string>,
  kind: string,
  ...parts: readonly string[]
): string {
  let id = deriveStableId(kind, ...parts);
  for (let suffix = 2; occupied.has(id); suffix += 1)
    id = deriveStableId(kind, ...parts, String(suffix));
  occupied.add(id);
  return id;
}

/**
 * Allocate fresh terminal and Base-Net IDs for a placed Cell interface or
 * supply marker. Instance IDs are reusable after deletion while a marker's
 * former Base Net may survive on other terminals, wires or MOS bulk defaults
 * (#2939), so never assume `deriveStableId("net-cell-pin", instanceId)` is free.
 */
export function allocatePlacedCellPinIds(
  document: SchematicDocument,
  instanceId: string,
  precedingEdits?: readonly DocumentEdits[number][],
): { terminalId: string; netId: string } {
  const occupied = occupiedCellPinObjectIds(document, precedingEdits);
  return {
    terminalId: freeDerivedCellPinId(occupied, "terminal", instanceId),
    netId: freeDerivedCellPinId(occupied, "net-cell-pin", instanceId),
  };
}
