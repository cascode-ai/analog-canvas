import {
  compileSpiceSources,
  compareCircuitIR,
  DETAIL_DIFFERENCE_KINDS,
  TOPOLOGY_DIFFERENCE_KINDS,
  type StructuralComparisonOptions,
} from "@icm/spice";
import { AGENT_API_VERSION } from "@icm/agent-adapter";
import type { AgentSessionClient } from "@icm/agent-client";

type CompiledIR = NonNullable<
  Awaited<ReturnType<typeof compileSpiceSources>>["ir"]
>;

/**
 * The root a netlist compares from (#2847): its one top Cell; else the one
 * named as the verified Cell; else the one top Cell that places anything,
 * since a definition nothing calls and that calls nothing (an unused model
 * stub) is no root.
 */
function rootCell(ir: CompiledIR, name: string | undefined) {
  const tops = ir.topCells;
  if (tops.length === 1) return tops[0];
  const named =
    name && tops.find((top) => top.toLowerCase() === name.toLowerCase());
  if (named) return named;
  const placing = tops.filter(
    (top) => ir.cells.find((cell) => cell.name === top)?.instances.length,
  );
  return placing.length === 1 ? placing[0] : undefined;
}

/** Uses the existing read-only structural export; never stages or edits a file. */
export async function compareExpectedNetlist(
  client: AgentSessionClient,
  documentId: string,
  expected: {
    text: string;
    cell?: string | undefined;
    compare?: StructuralComparisonOptions | undefined;
  },
  details = false,
  /** The verified Cell's name, which picks the export's root among several. */
  cellName?: string,
  checkedProject?: Awaited<
    ReturnType<AgentSessionClient["refreshSnapshot"]>
  >["snapshot"]["project"],
) {
  const checked =
    checkedProject ??
    (await client.refreshSnapshot(documentId)).snapshot.project;
  const exported = await client.projectResource({
    apiVersion: AGENT_API_VERSION,
    requestId: crypto.randomUUID(),
    operation: "read-netlist",
    rootDocumentId: documentId,
    format: "spice",
  });
  if (!exported.ok || exported.operation !== "read-netlist")
    return {
      status: "inconclusive",
      reasons: [
        exported.ok ? "Unexpected export response" : exported.error.message,
      ],
    };
  // Diagnostics and export are separate reads. A child edit can leave
  // both the root Cell and the Project structure revision unchanged.
  const current = (await client.refreshSnapshot(documentId)).snapshot.project;
  if (
    current.id !== checked.id ||
    current.structureRevision !== checked.structureRevision ||
    exported.structureRevision !== checked.structureRevision ||
    JSON.stringify(current.documents) !== JSON.stringify(checked.documents)
  )
    return {
      status: "inconclusive",
      exportStatus: "stale",
      reasons: [
        "The Project changed during verification. Verify the new revision.",
      ],
    };
  if (exported.netlist.status !== "ready" || exported.netlist.text === null)
    return {
      status: "inconclusive",
      exportStatus: "blocked",
      reasons: ["Current structural export is blocked"],
      diagnostics: exported.netlist.diagnostics,
    };
  const compile = (text: string) =>
    compileSpiceSources(
      [{ path: "comparison.cir", bytes: new TextEncoder().encode(text) }],
      "comparison.cir",
    );
  const [actual, reference] = await Promise.all([
    compile(exported.netlist.text),
    compile(expected.text),
  ]);
  if (
    !actual.successful ||
    !reference.successful ||
    !actual.ir ||
    !reference.ir
  )
    return {
      status: "inconclusive",
      reasons: ["Structural SPICE could not be compiled"],
      diagnostics: [...actual.diagnostics, ...reference.diagnostics],
    };
  const actualRoot = rootCell(actual.ir, cellName);
  const expectedRoot = expected.cell ?? rootCell(reference.ir, actualRoot);
  if (!actualRoot || !expectedRoot)
    return {
      status: "inconclusive",
      reasons: [
        "Select an unambiguous root Cell; expectedNetlist.cell selects the reference root",
      ],
    };
  const result = compareCircuitIR(
    actual.ir,
    reference.ir,
    actualRoot,
    expectedRoot,
    expected.compare,
  );
  const counts = Object.fromEntries(
    [...TOPOLOGY_DIFFERENCE_KINDS, ...DETAIL_DIFFERENCE_KINDS].map((kind) => [
      kind,
      result.differences.filter((d) => d.kind === kind).length,
    ]),
  );
  // A Cell whose Pins only stand in another order is fixed by one action
  // (#2349): the reference's port names, in its order.
  const fixes = result.differences.flatMap((difference) => {
    if (difference.kind !== "port-order") return [];
    const cell = reference.ir!.cells.find(
      (candidate) =>
        candidate.name.toLowerCase() === difference.cell.toLowerCase(),
    );
    if (!cell) return [];
    return [
      {
        cell: difference.cell,
        ...(difference.cell.toLowerCase() === expectedRoot.toLowerCase()
          ? { documentId }
          : {}),
        tool: "circuit_transform",
        action: {
          kind: "set-cell-pin-order",
          pins: cell.ports.map((port) => port.name),
        },
      },
    ];
  });
  return {
    summary: result.summary,
    status: result.status,
    topology: result.topology,
    counts,
    ...(fixes.length ? { fixes } : {}),
    reasons: result.reasons,
    ...(result.notes.length ? { notes: result.notes } : {}),
    comparedCells: result.comparedCells,
    basis: "structural-export",
    structureRevision: exported.structureRevision,
    ...(details
      ? {
          differences: result.differences,
          detailsTruncated: false,
        }
      : {}),
  };
}
