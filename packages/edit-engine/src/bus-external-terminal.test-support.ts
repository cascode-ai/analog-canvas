import {
  createEmptyDocument,
  createEmptyProject,
  CircuitProjectSchema,
  type CircuitProject,
  type ExternalSubcircuitDefinition,
  type RouteEndpoint,
} from "@icm/model";
import {
  builtInSymbols,
  createProjectSymbolResolver,
  externalSubcircuitSymbolId,
} from "@icm/symbols";
import { resolveEndpointConnection } from "@icm/derived";
import { createExternalSubcircuitInstance } from "./hierarchy-planner.js";
import {
  executeProjectTransaction,
  type ProjectStructureEdit,
} from "./project-transaction.js";
import { planCreateCellPin } from "./cell-pin-planner.js";
import type { SchematicEdit } from "./edit-schema.js";
import { proposeWireCommit, type WireSource } from "./wire-commit-planner.js";
import { signalEndpointMembers } from "./signal-endpoint.js";

let sequence = 0;
export function transact(
  project: CircuitProject,
  edits: readonly ProjectStructureEdit[],
) {
  const result = executeProjectTransaction(project, {
    transactionId: `bus-external-${++sequence}`,
    projectId: project.id,
    expectedStructureRevision: project.structureRevision,
    actor: { kind: "human", id: "bus-external" },
    edits: [...edits],
  });
  if (!result.ok)
    throw new Error(
      JSON.stringify({ error: result.error, diagnostics: result.diagnostics }),
    );
  return result.project;
}

export function documentEdit(
  project: CircuitProject,
  edits: SchematicEdit[],
  documentId = project.topDocumentId,
) {
  const document = project.documents.find((d) => d.id === documentId)!;
  return transact(project, [
    {
      kind: "transact_document",
      documentId,
      expectedRevision: document.revision,
      edits,
    },
  ]);
}

export const endpoint = (
  instanceId: string,
  pinName: string,
  memberId?: string,
): RouteEndpoint => ({
  kind: "terminal",
  instanceId,
  pinName,
  ...(memberId ? { memberId } : {}),
});

export const bits = [7, 6, 5, 4, 3, 2, 1, 0];
export const dataMembers = bits.map((bit) => ({
  id: `dac-d-${bit}`,
  name: `D<${bit}>`,
}));

/** A synthetic master with an eight-bit bus input and a scalar output. */
export function dac8(): ExternalSubcircuitDefinition {
  return {
    id: "dac",
    name: "dac8",
    terminals: [
      {
        id: "dac-d",
        name: "D<7:0>",
        direction: "input",
        signal: { members: structuredClone(dataMembers) },
      },
      { id: "dac-out", name: "OUT", direction: "output" },
    ],
    formalParameters: [],
    interfaceStatus: "declared",
  };
}

/** Add Cell Pins, as the Pin tool does: `[id, name, direction, x]`. */
export function withCellPins(
  project: CircuitProject,
  documentId: string,
  pins: readonly (readonly [
    string,
    string,
    "input" | "output" | "inout" | "passive",
    number,
  ])[],
): CircuitProject {
  let next = project;
  for (const [id, name, direction, x] of pins)
    next = transact(
      next,
      planCreateCellPin(next, documentId, {
        instance: {
          id,
          symbolId: "port",
          placement: { position: { x, y: 0 }, rotation: 0, mirror: "none" },
        },
        terminal: {
          id: `${id}-terminal`,
          name,
          netId: `${id}-net`,
          direction,
          interfaceInstanceIds: [id],
        },
        connectionEdits: [],
        signalExpression: name,
      }),
    );
  return next;
}

/** A top Cell with a `d<7:0>` bus Pin, an external caller X1 and an `out` Pin on OUT. */
export function busExternalProject(
  definition = dac8(),
  edit?: (project: CircuitProject) => void,
): CircuitProject {
  const project = createEmptyProject("bus-external", "Bus external", "top");
  project.documents[0]!.netlist!.name = "bus_top";
  project.externalSubcircuitDefinitions.push(definition);
  project.documents[0]!.instances.push(
    createExternalSubcircuitInstance("X1", definition, {
      position: { x: 300, y: 0 },
      rotation: 0,
      mirror: "none",
    }),
  );
  edit?.(project);
  const next = withCellPins(CircuitProjectSchema.parse(project), "top", [
    ["data", "d<7:0>", "input", 0],
    ["out", "out", "output", 600],
  ]);
  return documentEdit(next, [
    {
      kind: "connect_endpoints",
      from: endpoint("X1", "OUT"),
      to: endpoint("out", "P"),
      newNetId: "out-net",
    },
  ]);
}

/** Draw one whole-bus wire, as the Wire tool does, from the Pin to X1's bus pin. */
export function drawBusWire(project: CircuitProject): CircuitProject {
  const top = project.documents.find((d) => d.id === "top")!;
  const resolver = createProjectSymbolResolver(project, builtInSymbols);
  const at = (target: RouteEndpoint): WireSource => {
    const members = signalEndpointMembers(top, resolver, target);
    if (!members) throw new Error(`No bus at ${JSON.stringify(target)}`);
    return {
      endpoint: target,
      connection: resolveEndpointConnection(top, resolver, target)!,
      members,
      netId: members[0]!.netId,
      preludeEdits: [],
    };
  };
  const proposal = proposeWireCommit(
    at(endpoint("data", "P")),
    at(endpoint("X1", "D<7:0>")),
    [],
    { routeId: "data-bus", newNetId: "data-bus-net" },
  );
  return documentEdit(project, proposal.edits);
}

/** Custom artwork drawn from the automatic block: pins `D` and `Y`. */
export function artwork(options: {
  drawn?: readonly { id: string; name: string }[] | undefined;
  drawnOut?: readonly { id: string; name: string }[] | undefined;
  supply?: boolean | undefined;
}) {
  return (project: CircuitProject) => {
    const automatic = createProjectSymbolResolver(
      project,
      builtInSymbols,
    ).resolve(externalSubcircuitSymbolId("dac"))!.definition;
    const { hierarchicalBlock: _block, ...symbol } = structuredClone(automatic);
    const drawnName = (name: string) => (name === "OUT" ? "Y" : "D");
    project.componentDefinitions = [
      {
        symbol: {
          ...symbol,
          id: "dac-artwork",
          pins: symbol.pins
            .filter((pin) => !options.supply || pin.name === "OUT")
            .map(({ signalMembers: _members, ...pin }) => {
              const members =
                pin.name === "OUT" ? options.drawnOut : options.drawn;
              return {
                ...pin,
                name: drawnName(pin.name),
                ...(members ? { signalMembers: [...members] } : {}),
              };
            }),
        },
        circuitBinding: {
          definitionId: "dac",
          terminals: [
            options.supply
              ? { terminalId: "dac-d", supply: "VDD" as const }
              : { terminalId: "dac-d", pinName: "D" },
            { terminalId: "dac-out", pinName: "Y" },
          ],
        },
      },
    ];
    project.externalSubcircuitDefinitions[0]!.symbolId = "dac-artwork";
    project.documents[0]!.instances[0]!.symbolId = "dac-artwork";
  };
}

/** A Cell `dac_cell` whose Pins `D<7:0>` and `OUT` match the master's. */
export function withDacCell(project: CircuitProject): CircuitProject {
  const cell = createEmptyDocument("dac-cell", "dac_cell");
  cell.netlist!.name = "dac_cell";
  return withCellPins(
    { ...project, documents: [...project.documents, cell] },
    "dac-cell",
    [
      ["cell-d", "D<7:0>", "input", 0],
      ["cell-out", "OUT", "output", 200],
    ],
  );
}
