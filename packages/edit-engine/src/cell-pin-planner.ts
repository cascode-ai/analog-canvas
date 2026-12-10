// Cell Pins: adding one, the supply-edge rule for a supply Pin, VDD as a
// Cell Pin or a Global name, and a Pin's direction and order.
import type { Annotation, CircuitProject, SchematicDocument } from "@icm/model";
import {
  deriveStableId,
  foldNetName,
  isSupplyPortSymbol,
  projectCellInterface,
  parseSignalExpression,
} from "@icm/model";
import {
  derivePowerRailComponent,
  resolveDocumentLogicalNets,
  supplyMarkerForSymbol,
} from "@icm/derived";
import type { ProjectStructureEdit } from "./project-transaction.js";
import {
  requireDocument,
  transactDocument,
  type DocumentEdits,
} from "./cell-document-edits.js";
import { planRemoveCellTerminals } from "./cell-interface-change-planner.js";
import { designNetlistCellPorts } from "@icm/netlist";
import { CAN_WRITE_AUTHORED_PIN_ORDER } from "@icm/project-protocol";

/** The textbook edge for a supply terminal: VDD-like on top, ground-like
 * (a Named Ground's) below. Undefined for a signal. */
function supplyEdge(
  name: string,
  vddPower: boolean,
  groundPower = false,
): "north" | "south" | undefined {
  if (groundPower) return "south";
  if (vddPower || /^(?:v(?:dd|cc|pp|pwr)|avdd|dvdd)\w*$/iu.test(name))
    return "north";
  if (/^(?:v(?:ss|ee)|gnd|vgnd|avss|dvss|agnd|dgnd)\w*$/iu.test(name))
    return "south";
  return undefined;
}

interface SupplyEdgeTerminal {
  id: string;
  name: string;
  /** Drawn on VDD Power, or on a Named Ground. */
  vddPower: boolean;
  groundPower?: boolean;
}

/**
 * A supply terminal added to a Cell no parent has placed yet goes on the
 * block's top or bottom edge, where the textbook draws it and where its
 * supply wire need not cross the body (#1257). The edit follows the
 * terminal's own addition. A Cell already placed somewhere keeps the layout
 * its drawings were made with, so existing symbols never move.
 */
function supplyEdgePlacement(
  project: CircuitProject,
  document: SchematicDocument,
  terminals: readonly SupplyEdgeTerminal[],
  precedingEdits: readonly DocumentEdits[number][] = [],
): DocumentEdits {
  const placed = project.documents.some((parent) =>
    parent.instances.some((instance) => {
      const binding = instance.netlist?.binding;
      return (
        binding?.kind === "subcircuit" &&
        binding.childDocumentId === document.id
      );
    }),
  );
  if (placed) return [];
  let current = document.presentation.cellSymbol;
  const existingTerminals = new Map(
    (document.netlist?.terminals ?? []).map((terminal) => [
      terminal.id,
      terminal.name,
    ]),
  );
  for (const edit of precedingEdits) {
    if (edit.kind === "add_cell_terminal") {
      existingTerminals.set(edit.terminal.id, edit.terminal.name);
    } else if (edit.kind === "remove_cell_terminal") {
      existingTerminals.delete(edit.terminalId);
    } else if (edit.kind === "set_cell_symbol_presentation") {
      current = edit.presentation ?? undefined;
    }
  }
  const existingKeys = new Set(
    [...existingTerminals.values()].map((name) => foldNetName(name)),
  );
  const placements = [...(current?.pinPlacements ?? [])];
  for (const terminal of terminals) {
    const key = foldNetName(terminal.name);
    if (existingKeys.has(key)) continue;
    const side = supplyEdge(
      terminal.name,
      terminal.vddPower,
      terminal.groundPower,
    );
    if (!side) continue;
    const taken = new Set(
      placements
        .filter((placement) => placement.side === side)
        .map((placement) => placement.offset),
    );
    let offset = 0;
    for (let step = 1; taken.has(offset); step += 1)
      offset = (step % 2 ? 1 : -1) * Math.ceil(step / 2) * 20;
    placements.push({ terminalId: terminal.id, side, offset });
    existingKeys.add(key);
  }
  if (placements.length === (current?.pinPlacements?.length ?? 0)) return [];
  return [
    {
      kind: "set_cell_symbol_presentation",
      presentation: {
        ...current,
        pinPlacements: placements,
      },
    },
  ];
}

/**
 * The supply edge rule (#1257) for a Cell Pin that no Cell Pin command adds:
 * a local Power Rail adds its VDD terminal itself, and that terminal went to
 * the block's left side, under its inputs. A ring oscillator's three
 * inverters each took their VDD wire down past the incoming signal.
 */
export function planSupplyTerminalEdge(
  project: CircuitProject,
  documentId: string,
  terminals: readonly SupplyEdgeTerminal[],
): DocumentEdits {
  return supplyEdgePlacement(
    project,
    requireDocument(project, documentId),
    terminals,
  );
}

export function planCreateCellPin(
  project: CircuitProject,
  documentId: string,
  input: {
    instance: SchematicDocument["instances"][number];
    connectionEdits: DocumentEdits;
    precedingEdits?: readonly DocumentEdits[number][] | undefined;
    terminal: NonNullable<SchematicDocument["netlist"]>["terminals"][number];
    annotation?: Annotation;
    signalExpression?: string | undefined;
  },
): ProjectStructureEdit[] {
  const document = requireDocument(project, documentId);
  if (!document.netlist)
    throw new Error(`Cell has no interface: ${documentId}`);
  if (input.signalExpression !== undefined) {
    const names = parseSignalExpression(input.signalExpression);
    if (
      names.length > 1 &&
      input.connectionEdits.some(
        (edit) =>
          edit.kind !== "connect_endpoints" ||
          [edit.from, edit.to].some(
            (endpoint) =>
              endpoint.kind !== "terminal" ||
              endpoint.instanceId !== input.instance.id ||
              endpoint.pinName !== "P",
          ),
      )
    )
      throw new Error(
        "A vector Cell Pin cannot acquire scalar contacts during placement",
      );
    const members = names.map((name, index) => ({
      id: deriveStableId("signal-member", input.terminal.id, String(index)),
      name,
      netId:
        index === 0
          ? input.terminal.netId
          : deriveStableId("signal-net", input.terminal.id, String(index)),
    }));
    return planCreateCellPin(project, documentId, {
      ...input,
      signalExpression: undefined,
      terminal: {
        ...input.terminal,
        name: input.signalExpression.trim(),
        signal: { expression: input.signalExpression.trim(), members },
      },
      connectionEdits:
        names.length === 1 && input.connectionEdits.length
          ? input.connectionEdits
          : members.map((member) => {
              const endpoint = {
                kind: "terminal" as const,
                instanceId: input.instance.id,
                pinName: "P",
                ...(members.length > 1 ? { memberId: member.id } : {}),
              };
              return {
                kind: "connect_endpoints",
                from: endpoint,
                to: endpoint,
                newNetId: member.netId,
              };
            }),
    });
  }
  if (
    input.terminal.interfaceInstanceIds.length !== 1 ||
    input.terminal.interfaceInstanceIds[0] !== input.instance.id
  ) {
    throw new Error(
      "A Cell terminal must own exactly its placed Port Instance",
    );
  }
  if (
    input.instance.symbolId !== "port" &&
    input.instance.symbolId !== "port-filled" &&
    !isSupplyPortSymbol(input.instance.symbolId)
  ) {
    throw new Error(
      `Cell interface marker must be a Port or a supply port: ${input.instance.symbolId}`,
    );
  }
  return [
    transactDocument(project, documentId, [
      { kind: "add_instance", instance: input.instance },
      ...input.connectionEdits,
      { kind: "add_cell_terminal", terminal: input.terminal },
      ...supplyEdgePlacement(
        project,
        document,
        [
          {
            ...input.terminal,
            vddPower: input.instance.symbolId === "vdd-port",
            groundPower: input.instance.symbolId === "named-ground",
          },
        ],
        input.precedingEdits,
      ),
      ...(input.annotation
        ? [
            {
              kind: "upsert_schematic_annotation" as const,
              annotation: input.annotation,
            },
          ]
        : []),
    ]),
  ];
}

function powerMarkerGlobalClaim(input: {
  documentId: string;
  markerId: string;
  netId: string;
  name: string;
  powerDomain?: "vdd" | "ground" | undefined;
  evidenceId?: string | undefined;
}) {
  return {
    id:
      input.evidenceId ??
      deriveStableId(
        "connectivity-evidence",
        input.documentId,
        "power-marker",
        input.markerId,
        input.netId,
      ),
    kind: "name-claim" as const,
    netId: input.netId,
    name: input.name,
    scope: "global" as const,
    powerDomain: input.powerDomain ?? ("vdd" as const),
    owner: { kind: "power-marker" as const, objectId: input.markerId },
  };
}

/**
 * Place a supply marker (`vdd-port` or `named-ground`) directly in Global
 * scope (#2897), owning its global `power-marker` name claim without creating
 * a formal Cell Pin.
 */
export function planCreateGlobalSupplyMarker(
  project: CircuitProject,
  documentId: string,
  input: {
    instance: SchematicDocument["instances"][number];
    name: string;
    netId: string;
    powerDomain?: "vdd" | "ground" | undefined;
    connectionEdits: DocumentEdits;
    annotation?: Annotation | undefined;
    preludeEdits?: DocumentEdits;
    postEdits?: DocumentEdits;
  },
): ProjectStructureEdit[] {
  const document = requireDocument(project, documentId);
  if (!isSupplyPortSymbol(input.instance.symbolId)) {
    throw new Error(
      `Global supply marker must be a supply port: ${input.instance.symbolId}`,
    );
  }
  const name = input.name.trim();
  if (!name) throw new Error("A supply marker requires a name");
  if (foldNetName(name) === foldNetName("0")) {
    throw new Error("0 is SPICE ground; place ground instead");
  }
  const powerDomain = input.powerDomain ?? "vdd";
  if (powerDomain === "ground" && input.instance.symbolId !== "named-ground") {
    throw new Error(
      `Cannot place VDD supply marker "${name}" on ground-domain Net "${name}"`,
    );
  }
  return [
    transactDocument(project, documentId, [
      ...(input.preludeEdits ?? []),
      { kind: "add_instance", instance: input.instance },
      ...input.connectionEdits,
      {
        kind: "upsert_connectivity_evidence",
        evidence: powerMarkerGlobalClaim({
          documentId: document.id,
          markerId: input.instance.id,
          netId: input.netId,
          name,
          powerDomain,
        }),
      },
      ...(input.annotation
        ? [
            {
              kind: "upsert_schematic_annotation" as const,
              annotation: input.annotation,
            },
          ]
        : []),
      ...(input.postEdits ?? []),
    ]),
  ];
}

/**
 * Make a Net a Cell Pin with no drawn Port, as a netlist's `.subckt` pin is
 * read (#2849): an unplaced Port owns the Pin, so a Net drawn only with Net
 * labels keeps its labels and wires. A name no Net has yet declares a Pin
 * nothing connects, as a `.subckt` pin no device uses. remove-cell-terminal
 * takes the Pin away again and leaves the Net as it was drawn.
 */
export function planAddCellTerminal(
  project: CircuitProject,
  documentId: string,
  net: string,
  direction: "input" | "output" | "inout" | "passive" = "passive",
): ProjectStructureEdit[] {
  const document = requireDocument(project, documentId);
  if (!document.netlist)
    throw new Error(`Cell has no interface: ${documentId}`);
  const { groups } = resolveDocumentLogicalNets(document);
  const byId = groups.find(
    (group) => group.id === net || group.baseNetIds.includes(net),
  );
  const matches = byId
    ? [byId]
    : groups.filter(
        (group) =>
          group.name !== undefined &&
          foldNetName(group.name) === foldNetName(net),
      );
  if (matches.length > 1)
    throw new Error(
      `${net} names ${matches.length} Nets (${matches.map((group) => group.id).join(", ")}); give one ID`,
    );
  const target = matches[0];
  const name = target ? target.name : net;
  if (!name)
    throw new Error(
      `Net ${net} has no name for its Pin; name it first, as add-label does`,
    );
  if (target?.scope === "global")
    throw new Error(
      `Net ${name} is Global; a Cell Pin names a local Net, so make it local first`,
    );
  const pin = document.netlist.terminals.find(
    (terminal) =>
      target?.formalTerminalIds.includes(terminal.id) ||
      foldNetName(terminal.name) === foldNetName(name),
  );
  if (pin) throw new Error(`Net ${name} is Cell Pin ${pin.name} already`);
  const occupiedIds = new Set([
    ...document.instances.map((item) => item.id),
    ...document.nets.map((item) => item.id),
    ...document.netlist.terminals.map((item) => item.id),
  ]);
  const freeId = (kind: string) => {
    let id = deriveStableId(kind, documentId, name);
    for (let suffix = 2; occupiedIds.has(id); suffix += 1)
      id = deriveStableId(kind, documentId, name, String(suffix));
    occupiedIds.add(id);
    return id;
  };
  const instanceId = freeId("cell-pin");
  const portNetId = freeId("cell-pin-net");
  const pinEndpoint = {
    kind: "terminal" as const,
    instanceId,
    pinName: "P",
  };
  return planCreateCellPin(project, documentId, {
    instance: { id: instanceId, symbolId: "port", placement: null },
    connectionEdits: [
      {
        kind: "connect_endpoints",
        from: pinEndpoint,
        to: pinEndpoint,
        newNetId: portNetId,
      },
      ...(target
        ? [
            {
              kind: "merge_nets" as const,
              targetNetId: target.id,
              sourceNetId: portNetId,
            },
          ]
        : []),
    ],
    terminal: {
      id: freeId("cell-terminal"),
      name,
      netId: target?.id ?? portNetId,
      direction,
      interfaceInstanceIds: [instanceId],
    },
  });
}

export type VddConnectionMode = "cell-pin" | "global";

/**
 * Switch the electrical role of the VDD artwork without touching its Base-Net
 * membership or geometry. Cell-Pin mode is represented by the existing formal
 * interface object; Global mode is represented by the existing marker-owned
 * name claim. The target is a Port instance ID or Rail route ID. Markers
 * sharing one physical Base Net move together so the same
 * conductor can never be both interface styles at once.
 */
export function planSetVddConnectionMode(
  project: CircuitProject,
  documentId: string,
  instanceId: string,
  mode: VddConnectionMode,
): ProjectStructureEdit[] {
  const document = requireDocument(project, documentId);
  if (!document.netlist) {
    throw new Error(`Cell has no interface: ${documentId}`);
  }
  const selected = document.instances.find(
    (instance) => instance.id === instanceId,
  );
  const selectedRail = document.routes.find(
    (route) => route.id === instanceId && route.presentation === "power-rail",
  );
  if (!isSupplyPortSymbol(selected?.symbolId ?? "") && !selectedRail) {
    throw new Error(`Instance is not a supply port: ${instanceId}`);
  }
  // The name a marker drawn without one takes: VDD, or a Named Ground's VSS.
  const defaultName =
    (selected && supplyMarkerForSymbol(selected.symbolId)?.name) ?? "VDD";
  const net = document.nets.find((candidate) =>
    selectedRail
      ? candidate.id === selectedRail.netId
      : candidate.terminals.some(
          (terminal) =>
            terminal.instanceId === instanceId && terminal.pinName === "P",
        ),
  );
  if (!net) throw new Error(`VDD Power has no Net: ${instanceId}`);

  const markerIds = new Set(
    net.terminals.flatMap((terminal) => {
      const instance = document.instances.find(
        (candidate) => candidate.id === terminal.instanceId,
      );
      return instance &&
        terminal.pinName === "P" &&
        isSupplyPortSymbol(instance.symbolId)
        ? [instance.id]
        : [];
    }),
  );
  // A Rail is owned by its power label, whereas a Port is owned by its
  // instance. Resolve both into the same supply-role transaction. Do not
  // infer ownership from unrelated labels on the same electrical Net.
  const railLabels = new Map<string, Annotation>();
  const legacyRailOwners = new Set<string>();
  const preparation: DocumentEdits = [];
  const visitedRoutes = new Set<string>();
  let selectedMarkerId = instanceId;
  for (const route of document.routes) {
    if (
      route.netId !== net.id ||
      route.presentation !== "power-rail" ||
      visitedRoutes.has(route.id)
    )
      continue;
    const rail = derivePowerRailComponent(document, route.id);
    if (!rail) continue;
    for (const id of rail.routeIds) {
      visitedRoutes.add(id);
      legacyRailOwners.add(id);
    }
    for (const id of rail.junctionIds) legacyRailOwners.add(id);
    const labels = document.annotations.filter(
      (annotation) =>
        annotation.kind === "power-label" &&
        annotation.anchor.kind === "object" &&
        rail.junctionIds.includes(annotation.anchor.objectId),
    );
    if (labels.length === 0) {
      const junction = document.junctions.find(
        (item) => item.id === rail.endpointJunctionIds[0],
      );
      if (!junction) throw new Error("Power rail has no endpoint");
      const label: Annotation = {
        id: deriveStableId("power-label", document.id, route.id),
        kind: "power-label",
        netId: net.id,
        binding: { kind: "net-name", netId: net.id },
        anchor: {
          kind: "object",
          objectId: junction.id,
          localOffset: { x: 10, y: 10 },
          fallbackPosition: {
            x: junction.position.x + 10,
            y: junction.position.y + 10,
          },
        },
        alignment: "start",
        rotation: 0,
        locked: false,
        visible: false,
      };
      labels.push(label);
      preparation.push({
        kind: "upsert_schematic_annotation",
        annotation: label,
      });
    }
    for (const label of labels) {
      markerIds.add(label.id);
      railLabels.set(label.id, label);
    }
    if (selectedRail && rail.routeIds.includes(selectedRail.id))
      selectedMarkerId = labels[0]!.id;
  }
  const markerForTerminal = (
    terminal: NonNullable<SchematicDocument["netlist"]>["terminals"][number],
  ) =>
    terminal.interfaceAnnotationId &&
    railLabels.has(terminal.interfaceAnnotationId)
      ? terminal.interfaceAnnotationId
      : terminal.interfaceInstanceIds[0]!;
  const annotationsForMarker = (markerId: string) =>
    railLabels.has(markerId)
      ? [railLabels.get(markerId)!]
      : document.annotations.filter(
          (annotation) =>
            annotation.kind === "power-label" &&
            annotation.anchor.kind === "object" &&
            annotation.anchor.objectId === markerId,
        );
  const terminalByMarkerId = new Map(
    document.netlist.terminals.flatMap((terminal) =>
      terminal.netId === net.id && markerIds.has(markerForTerminal(terminal))
        ? [[markerForTerminal(terminal), terminal] as const]
        : [],
    ),
  );
  const selectedTerminal = terminalByMarkerId.get(selectedMarkerId);
  const ownedClaims = document.connectivityEvidence.filter(
    (
      evidence,
    ): evidence is Extract<
      SchematicDocument["connectivityEvidence"][number],
      { kind: "name-claim" }
    > =>
      evidence.kind === "name-claim" &&
      evidence.owner.kind === "power-marker" &&
      (markerIds.has(evidence.owner.objectId) ||
        legacyRailOwners.has(evidence.owner.objectId)) &&
      evidence.netId === net.id,
  );
  const logicalName = resolveDocumentLogicalNets(document).byBaseNetId.get(
    net.id,
  )?.name;

  if (mode === "global") {
    if (!selectedTerminal) return [];
    const terminals = [...terminalByMarkerId.values()];
    const names = new Map<string, string>();
    for (const terminal of terminals) {
      const folded = foldNetName(terminal.name);
      if (!names.has(folded)) names.set(folded, terminal.name);
    }
    if (names.size !== 1) {
      throw new Error(
        "One physical VDD Net exposes several Cell Pin names; unify them before making it Global",
      );
    }
    const retainedFormalOnNet = document.netlist.terminals.find(
      (terminal) =>
        terminal.netId === net.id &&
        !terminalByMarkerId.has(markerForTerminal(terminal)),
    );
    if (retainedFormalOnNet) {
      throw new Error(
        `Net ${retainedFormalOnNet.name} still has a non-VDD formal Cell Pin; disconnect it before making VDD Global`,
      );
    }
    const name = [...names.values()][0] ?? logicalName ?? defaultName;
    const annotationEdits: DocumentEdits = [
      ...preparation,
      ...ownedClaims
        .filter(
          (claim) =>
            claim.owner.kind === "power-marker" &&
            legacyRailOwners.has(claim.owner.objectId),
        )
        .map((claim) => ({
          kind: "remove_connectivity_evidence" as const,
          evidenceId: claim.id,
        })),
    ];
    for (const markerId of markerIds) {
      const priorClaim = ownedClaims.find(
        (claim) =>
          claim.owner.kind === "power-marker" &&
          claim.owner.objectId === markerId,
      );
      annotationEdits.push({
        kind: "upsert_connectivity_evidence",
        evidence: powerMarkerGlobalClaim({
          documentId: document.id,
          markerId,
          netId: net.id,
          name,
          evidenceId: priorClaim?.id,
        }),
      });
      for (const annotation of annotationsForMarker(markerId)) {
        annotationEdits.push({
          kind: "upsert_schematic_annotation",
          annotation: {
            ...annotation,
            netId: net.id,
            binding: { kind: "net-name", netId: net.id },
          },
        });
      }
    }
    const removal = planRemoveCellTerminals(
      project,
      documentId,
      terminals.map((terminal) => terminal.id),
      [],
    );
    return removal.map((edit) =>
      edit.kind === "transact_document" && edit.documentId === documentId
        ? { ...edit, edits: [...edit.edits, ...annotationEdits] }
        : edit,
    );
  }

  if (selectedTerminal) return [];
  const blockingClaim = document.connectivityEvidence.find(
    (evidence) =>
      evidence.kind === "name-claim" &&
      evidence.netId === net.id &&
      evidence.scope === "global" &&
      !(
        evidence.owner.kind === "power-marker" &&
        (markerIds.has(evidence.owner.objectId) ||
          legacyRailOwners.has(evidence.owner.objectId))
      ),
  );
  if (blockingClaim) {
    throw new Error(
      "This conductor still has another Global declaration; remove or change that owner before making VDD a Cell Pin",
    );
  }
  const claimNames = new Map<string, string>();
  for (const claim of ownedClaims) {
    const folded = foldNetName(claim.name);
    if (!claimNames.has(folded)) claimNames.set(folded, claim.name);
  }
  if (claimNames.size > 1) {
    throw new Error(
      "One physical VDD Net has several Global names; unify them before making it a Cell Pin",
    );
  }
  const name = [...claimNames.values()][0] ?? logicalName ?? defaultName;
  const occupiedIds = new Set([
    ...document.instances.map((item) => item.id),
    ...document.nets.map((item) => item.id),
    ...document.routes.map((item) => item.id),
    ...document.junctions.map((item) => item.id),
    ...document.annotations.map((item) => item.id),
    ...document.connectivityEvidence.map((item) => item.id),
    ...document.noConnects.map((item) => item.id),
    ...document.netlist.terminals.map((item) => item.id),
  ]);
  const edits: DocumentEdits = [
    ...preparation,
    ...ownedClaims.map((claim) => ({
      kind: "remove_connectivity_evidence" as const,
      evidenceId: claim.id,
    })),
  ];
  const addedTerminalIds: string[] = [];
  for (const markerId of markerIds) {
    const existingTerminal = terminalByMarkerId.get(markerId);
    if (railLabels.has(markerId)) {
      edits.push({
        kind: "upsert_connectivity_evidence",
        evidence: {
          id: deriveStableId(
            "connectivity-evidence",
            document.id,
            "power-marker",
            markerId,
            net.id,
          ),
          kind: "name-claim",
          netId: net.id,
          name,
          scope: "local",
          powerDomain: "vdd",
          owner: { kind: "power-marker", objectId: markerId },
        },
      });
    }
    let terminalId =
      existingTerminal?.id ?? `terminal-${markerId.toLowerCase()}`;
    if (!existingTerminal) {
      let suffix = 2;
      while (occupiedIds.has(terminalId)) {
        terminalId = `terminal-${markerId.toLowerCase()}-${suffix}`;
        suffix += 1;
      }
      occupiedIds.add(terminalId);
      edits.push({
        kind: "add_cell_terminal",
        terminal: {
          id: terminalId,
          name,
          netId: net.id,
          direction: "inout",
          interfaceInstanceIds: railLabels.has(markerId) ? [] : [markerId],
          ...(railLabels.has(markerId)
            ? { interfaceAnnotationId: markerId }
            : {}),
        },
      });
      addedTerminalIds.push(terminalId);
    }
    for (const annotation of annotationsForMarker(markerId)) {
      edits.push({
        kind: "upsert_schematic_annotation",
        annotation: {
          ...annotation,
          netId: net.id,
          binding: { kind: "cell-terminal-name", terminalId },
        },
      });
    }
  }
  // The markers of one Net form one Cell Pin; the first new one stands for
  // it on the block, on top, when no marker of it had a terminal before.
  if (addedTerminalIds.length === markerIds.size && addedTerminalIds[0])
    edits.push(
      ...supplyEdgePlacement(project, document, [
        {
          id: addedTerminalIds[0],
          name,
          vddPower: selected?.symbolId !== "named-ground",
          groundPower: selected?.symbolId === "named-ground",
        },
      ]),
    );
  return [transactDocument(project, documentId, edits)];
}

export function planUpdateCellTerminalDirection(
  project: CircuitProject,
  documentId: string,
  terminalId: string,
  direction: "input" | "output" | "inout" | "passive",
): ProjectStructureEdit[] {
  return [
    transactDocument(project, documentId, [
      { kind: "update_cell_terminal", terminalId, direction },
    ]),
  ];
}

/** Update every authored declaration represented by one projected formal Port. */
export function planUpdateCellPortDirection(
  project: CircuitProject,
  documentId: string,
  portId: string,
  direction: "input" | "output" | "inout" | "passive",
): ProjectStructureEdit[] {
  const document = requireDocument(project, documentId);
  const port = projectCellInterface(document.netlist).ports.find(
    (candidate) => candidate.id === portId,
  );
  if (!port)
    throw new Error(`Cell port does not exist: ${documentId}.${portId}`);
  const edits = port.terminalIds.flatMap((terminalId) => {
    const terminal = document.netlist?.terminals.find(
      (candidate) => candidate.id === terminalId,
    );
    return terminal?.direction === direction
      ? []
      : [
          {
            kind: "update_cell_terminal" as const,
            terminalId,
            direction,
          },
        ];
  });
  return edits.length > 0 ? [transactDocument(project, documentId, edits)] : [];
}

export function planReorderCellTerminal(
  project: CircuitProject,
  documentId: string,
  terminalId: string,
  delta: -1 | 1,
): ProjectStructureEdit[] {
  const document = requireDocument(project, documentId);
  const terminals = document.netlist?.terminals ?? [];
  const index = terminals.findIndex((terminal) => terminal.id === terminalId);
  const next = index + delta;
  if (index < 0 || next < 0 || next >= terminals.length) return [];
  const terminalIds = terminals.map((terminal) => terminal.id);
  [terminalIds[index], terminalIds[next]] = [
    terminalIds[next]!,
    terminalIds[index]!,
  ];
  return [
    transactDocument(project, documentId, [
      { kind: "reorder_cell_terminals", terminalIds },
    ]),
  ];
}

/**
 * Order a Cell's Pins by name, as a reference netlist lists them (#2349):
 * the named Pins first, in the order given, the others after them in their
 * own order; each keeps its marker declarations together. Names match a Pin
 * as Port names do, by folded spelling. An unknown or repeated name is
 * refused. A drawn Cell's netlist lists its supplies before its signals
 * (#2177) unless its author ordered them otherwise: an order that puts a
 * supply after a signal marks the Cell's order authored (#2843), and the
 * netlist and every caller then follow it.
 */
export function planSetCellPinOrder(
  project: CircuitProject,
  documentId: string,
  names: readonly string[],
): ProjectStructureEdit[] {
  const document = requireDocument(project, documentId);
  const ports = projectCellInterface(document.netlist).ports;
  const named: (typeof ports)[number][] = [];
  for (const name of names) {
    const port = ports.find((candidate) => candidate.key === foldNetName(name));
    if (!port)
      throw new Error(
        `set-cell-pin-order: ${name} is not a Pin of this Cell; its Pins are ${ports.map((candidate) => candidate.name).join(", ") || "none"}`,
      );
    if (named.includes(port))
      throw new Error(`set-cell-pin-order: ${name} is named twice`);
    named.push(port);
  }
  const ordered = [...named, ...ports.filter((port) => !named.includes(port))];
  const terminalIds = ordered.flatMap((port) => port.terminalIds);
  const netlist = document.netlist!;
  const terminalById = new Map(
    netlist.terminals.map((terminal) => [terminal.id, terminal]),
  );
  // The netlist as it would print in the new order, the Cell's order
  // authored or not: whether the named Pins come out as asked.
  const printedOrder = (authored: boolean) => {
    const printed = designNetlistCellPorts(
      {
        ...project,
        documents: project.documents.map((candidate) =>
          candidate.id === documentId
            ? {
                ...document,
                netlist: {
                  ...netlist,
                  terminals: terminalIds.map((id) => terminalById.get(id)!),
                  ...(authored && { pinOrder: "authored" as const }),
                },
              }
            : candidate,
        ),
      },
      documentId,
    );
    if (!printed) return { asked: true, supplies: [] };
    const order: (typeof ports)[number][] = [];
    for (const item of printed) {
      const port = named.find((candidate) => candidate.id === item.portId);
      if (port && !order.includes(port)) order.push(port);
    }
    return {
      asked: order.every((port, index) => port === named[index]),
      supplies: printed.filter((item) => item.supply).map((item) => item.name),
    };
  };
  const authored = netlist.pinOrder === "authored";
  const current = printedOrder(authored);
  if (!current.asked) {
    const asked = named.map((port) => port.name).join(" ");
    if (!CAN_WRITE_AUTHORED_PIN_ORDER)
      throw new Error(
        `set-cell-pin-order: a drawn Cell's netlist puts its supplies (${current.supplies.join(", ")}) before its signals; listing ${asked} as asked needs a newer Project writer. Keep your draft and retry after the regional update`,
      );
    if (authored || !printedOrder(true).asked)
      throw new Error(
        `set-cell-pin-order: the netlist cannot list ${asked} in this order`,
      );
    return [
      transactDocument(project, documentId, [
        { kind: "reorder_cell_terminals", terminalIds, pinOrder: "authored" },
      ]),
    ];
  }
  if (terminalIds.every((id, index) => id === netlist.terminals[index]?.id))
    return [];
  return [
    transactDocument(project, documentId, [
      { kind: "reorder_cell_terminals", terminalIds },
    ]),
  ];
}

/**
 * Reorder projected formal Ports by swapping two, each keeping its marker
 * declarations together; the Ports between them stay put. Cell properties
 * swaps a signal with its neighbour in netlist order, past the supplies the
 * netlist lists first (#2177).
 */
export function planSwapCellPorts(
  project: CircuitProject,
  documentId: string,
  portId: string,
  otherPortId: string,
): ProjectStructureEdit[] {
  const document = requireDocument(project, documentId);
  const ports = projectCellInterface(document.netlist).ports;
  const index = ports.findIndex((port) => port.id === portId);
  const next = ports.findIndex((port) => port.id === otherPortId);
  for (const [found, id] of [
    [index, portId],
    [next, otherPortId],
  ] as const)
    if (found < 0)
      throw new Error(`Cell port does not exist: ${documentId}.${id}`);
  if (index === next) return [];
  const orderedGroups = ports.map((port) => [...port.terminalIds]);
  [orderedGroups[index], orderedGroups[next]] = [
    orderedGroups[next]!,
    orderedGroups[index]!,
  ];
  return [
    transactDocument(project, documentId, [
      {
        kind: "reorder_cell_terminals",
        terminalIds: orderedGroups.flat(),
      },
    ]),
  ];
}
