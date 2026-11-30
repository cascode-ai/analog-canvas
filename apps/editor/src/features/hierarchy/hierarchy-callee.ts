// What a hierarchy instance calls, a Cell or an external circuit, and every
// use of it: the lookups the hierarchy refactors share.
import { reviewedExternalDefinitionBinding } from "@icm/devices";
import {
  projectCellInterface,
  type CircuitProject,
  type SchematicDocument,
} from "@icm/model";

/** One instance of a Cell, in the definition that places it. */
export interface CellUse {
  documentId: string;
  instanceId: string;
}

export function requireCell(
  project: CircuitProject,
  id: string,
): SchematicDocument {
  const cell = project.documents.find((item) => item.id === id);
  if (!cell?.netlist) throw new Error(`Cell not found: ${id}`);
  return cell;
}

/** A use's parent, its instance and the Cell it places. */
export function resolveCellUse(project: CircuitProject, use: CellUse) {
  const parent = requireCell(project, use.documentId);
  const instance = parent.instances.find((item) => item.id === use.instanceId);
  const binding = instance?.netlist?.binding;
  if (!instance || binding?.kind !== "subcircuit")
    throw new Error("Choose an instance of a Cell");
  return {
    parent,
    instance,
    cell: requireCell(project, binding.childDocumentId),
  };
}

/** Every instance of a Cell, in every definition that places it. */
export function cellUses(project: CircuitProject, cellId: string): CellUse[] {
  return project.documents.flatMap((document) =>
    document.instances.flatMap((instance) =>
      instance.netlist?.binding?.kind === "subcircuit" &&
      instance.netlist.binding.childDocumentId === cellId
        ? [{ documentId: document.id, instanceId: instance.id }]
        : [],
    ),
  );
}

/** One port a call meets, by name; a bus port lists its ordered members. */
export interface CallPort {
  name: string;
  members?: readonly { id: string; name: string }[];
}

/** What a use calls: a Cell, or an external circuit (#2728). */
export interface Callee {
  name: string;
  ports: CallPort[];
  cell?: SchematicDocument;
}

export function cellCallee(cell: SchematicDocument): Callee {
  return {
    name: cell.name,
    cell,
    ports: projectCellInterface(cell.netlist!).ports.map((port) => {
      const members = cell.netlist!.terminals.find(
        (terminal) => terminal.id === port.id,
      )?.signal?.members;
      return {
        name: port.name,
        ...(members && members.length > 1 ? { members } : {}),
      };
    }),
  };
}

/** A use's parent, its instance and what it calls: a Cell or an external circuit. */
export function resolveCall(project: CircuitProject, use: CellUse) {
  const parent = requireCell(project, use.documentId);
  const instance = parent.instances.find((item) => item.id === use.instanceId);
  const binding = instance?.netlist?.binding;
  if (binding?.kind === "subcircuit") {
    const { cell } = resolveCellUse(project, use);
    return { parent, instance: instance!, callee: cellCallee(cell) };
  }
  const definition =
    binding?.kind === "external-subcircuit"
      ? project.externalSubcircuitDefinitions.find(
          (item) => item.id === binding.definitionId,
        )
      : undefined;
  if (!instance || !definition)
    throw new Error("Choose an instance of a Cell or an external circuit");
  // A PDK device's symbol names its own pins, not the circuit's ports.
  if (reviewedExternalDefinitionBinding(definition, instance.symbolId))
    throw new Error(
      `${instance.reference ?? instance.id} is drawn as a reviewed device of ${definition.name}; only a block or its custom artwork can move to a Cell`,
    );
  const callee: Callee = {
    name: definition.name,
    ports: definition.terminals.map(({ name, signal }) => ({
      name,
      ...(signal ? { members: signal.members } : {}),
    })),
  };
  return { parent, instance, callee };
}

/** Every use of what this one calls: its Cell's, or its external circuit's. */
export function calleeUses(project: CircuitProject, use: CellUse): CellUse[] {
  const binding = resolveCall(project, use).instance.netlist!.binding!;
  if (binding.kind === "subcircuit")
    return cellUses(project, binding.childDocumentId);
  const definitionId =
    binding.kind === "external-subcircuit" ? binding.definitionId : undefined;
  return project.documents.flatMap((document) =>
    document.instances.flatMap((instance) => {
      const other = instance.netlist?.binding;
      return other?.kind === "external-subcircuit" &&
        other.definitionId === definitionId
        ? [{ documentId: document.id, instanceId: instance.id }]
        : [];
    }),
  );
}
