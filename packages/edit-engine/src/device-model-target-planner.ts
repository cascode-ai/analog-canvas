// Switching a device between its ordinary binding and one reviewed external
// model target, without renaming the Instance.
import type {
  CircuitProject,
  ExternalSubcircuitDefinition,
  Instance,
  SchematicDocument,
} from "@icm/model";
import { deriveStableId, projectCellInterface } from "@icm/model";
import { pdkSubstrateDefaultNet } from "@icm/derived";
import {
  builtInModelContract,
  builtInModelDefaults,
  deviceDescriptor,
  bindsExternalAsPassive,
  bindsProjectCell,
  boundPartParameters,
  externalCallParameterContract,
  hasCanvasGenericModel,
  hasReviewedParameter,
  ics55MosType,
  instanceEvidence,
  instanceParameterContract,
  isGenericBlockTarget,
  logicGateInputInfo,
  logicGateSymbolId,
  matchGateCellPins,
  matchGateExternalPins,
  matchingGenericModelName,
  convertMosJunctionOverrides,
  directResistanceChange,
  namesModelOutsideSources,
  placedSubcircuitTarget,
  reviewedExternalDefinitionBinding,
  capturedExternalParameter,
  reviewedExternalBindingForMaster,
  reviewedExternalBindingSupportsSymbol,
  reviewedExternalModelSuggestions,
  spokenGatePins,
  standardCellBindingForMaster,
  subcircuitDescriptor,
  type DeviceDescriptor,
  type GateCellPinMatch,
} from "@icm/devices";
import {
  builtInSymbols,
  createProjectSymbolResolver,
  drawnPinNames,
} from "@icm/symbols";
import type { ProjectStructureEdit } from "./project-transaction.js";
import { boundMasterNameEdits } from "./bound-master-name.js";
import {
  requireDocument,
  transactDocument,
  type DocumentEdits,
} from "./cell-document-edits.js";

/**
 * The stable ids of a new definition of this master, and of its terminals.
 * An older definition can hold the plain id under another name (a
 * definition renamed in place); the new one then takes the next suffix.
 */
function freshExternalDefinitionIds(
  project: CircuitProject,
  masterName: string,
): { id: string; terminalId(index: number): string } {
  const name = masterName.toLowerCase();
  const taken = new Set(
    project.externalSubcircuitDefinitions.map((definition) => definition.id),
  );
  let suffix: string[] = [];
  for (
    let n = 2;
    taken.has(deriveStableId("external-subcircuit", name, ...suffix));
    n += 1
  )
    suffix = [String(n)];
  return {
    id: deriveStableId("external-subcircuit", name, ...suffix),
    terminalId: (index) =>
      deriveStableId(
        "external-subcircuit-terminal",
        name,
        String(index),
        ...suffix,
      ),
  };
}

function matchingReviewedExternalDefinition(
  project: CircuitProject,
  definitionId: string,
  symbolId: string,
) {
  const definition = project.externalSubcircuitDefinitions.find(
    (candidate) => candidate.id === definitionId,
  );
  if (!definition) return undefined;
  const binding =
    reviewedExternalDefinitionBinding(definition, symbolId) ??
    // A pre-#1298 Var Cap can still clear its old PDK binding. It cannot
    // select that model again because the new target checks the artwork.
    (definition.presentation
      ? undefined
      : reviewedExternalDefinitionBinding(definition));
  if (!binding) return undefined;
  return { definition, binding };
}

function removedPropertyTerminalEdits(
  document: SchematicDocument,
  instanceId: string,
  currentBinding: ReturnType<typeof matchingReviewedExternalDefinition>,
  nextBinding?: ReturnType<typeof reviewedExternalBindingForMaster>,
): DocumentEdits {
  if (!currentBinding) return [];
  const edits: DocumentEdits = [];
  for (const terminal of currentBinding.binding.terminals) {
    if (terminal.interaction !== "property") continue;
    const pin = terminal.pinName.toLowerCase();
    const connected = document.nets.some((net) =>
      net.terminals.some(
        (member) =>
          member.instanceId === instanceId &&
          member.pinName.toLowerCase() === pin,
      ),
    );
    if (!connected) continue;
    const next = nextBinding?.terminals.find(
      (item) =>
        item.interaction === "property" && item.pinName.toLowerCase() === pin,
    );
    if (!nextBinding || !next) {
      edits.push({
        kind: "set_property_terminal_net",
        instanceId,
        pinName: terminal.pinName,
        netId: null,
      });
    } else if (
      (terminal.role === "substrate" && next.supply === "VDD") ||
      (terminal.supply === "VDD" && next.role === "substrate")
    ) {
      const reference =
        document.instances.find((item) => item.id === instanceId)?.reference ??
        instanceId;
      throw new Error(
        `${reference}: disconnect terminal ${terminal.pinName} before switching to ${nextBinding.masterName}. Its connection changes from ${terminal.supply ?? terminal.role} to ${next.supply ?? next.role}.`,
      );
    }
  }
  return edits;
}

/**
 * A substrate terminal the new model brings, on no Net yet, takes the Cell's
 * substrate default, as placing the part with that model would (#1619). A
 * poly resistor's B is never drawn, so left unbound it blocked export.
 */
function substrateDefaultEdits(
  document: SchematicDocument,
  instanceId: string,
  binding: NonNullable<ReturnType<typeof reviewedExternalDefinitionBinding>>,
): DocumentEdits {
  const net = pdkSubstrateDefaultNet(document);
  if (!net) return [];
  return binding.terminals.flatMap((terminal) =>
    terminal.interaction === "property" &&
    terminal.role === "substrate" &&
    !document.nets.some((item) =>
      item.terminals.some(
        (member) =>
          member.instanceId === instanceId &&
          member.pinName.toLowerCase() === terminal.pinName.toLowerCase(),
      ),
    )
      ? [
          {
            kind: "set_property_terminal_net" as const,
            instanceId,
            pinName: terminal.pinName,
            netId: net.id,
          },
        ]
      : [],
  );
}

/** Whether a Cell calls `targetId`, itself or through the Cells it places. */
function cellReaches(
  project: CircuitProject,
  cellId: string,
  targetId: string,
): boolean {
  const visited = new Set<string>();
  const visit = (id: string): boolean => {
    if (id === targetId) return true;
    if (visited.has(id)) return false;
    visited.add(id);
    return (
      project.documents.find((document) => document.id === id)?.instances ?? []
    ).some((instance) => {
      const binding = instance.netlist?.binding;
      return binding?.kind === "subcircuit" && visit(binding.childDocumentId);
    });
  };
  return visit(cellId);
}

/** A Document with a formal interface: a Cell a part can call. */
type Cell = SchematicDocument & {
  netlist: NonNullable<SchematicDocument["netlist"]>;
};
const isCell = (document: SchematicDocument): document is Cell =>
  Boolean(document.netlist);

function cellPinMatch(cell: Cell, symbolId: string) {
  return matchGateCellPins(symbolId, {
    name: cell.netlist.name,
    portNames: projectCellInterface(cell.netlist).ports.map(
      (port) => port.name,
    ),
  });
}

/**
 * The Cells of the Project a Library gate, flip-flop, op-amp or comparator
 * drawn in this Document may call (#1450, #1689, #1878): those whose Pins
 * fit it, and none that would call the Document itself.
 */
export function gateCellTargets(
  project: CircuitProject,
  documentId: string,
  symbolId: string,
): Cell[] {
  return project.documents
    .filter(isCell)
    .filter(
      (cell) =>
        cellPinMatch(cell, symbolId)?.ok &&
        !cellReaches(project, cell.id, documentId),
    );
}

/**
 * The external definitions of the Project a Library part may call (#1928):
 * those that name their ports, and whose ports fit it.
 */
export function gateExternalTargets(
  project: CircuitProject,
  symbolId: string,
): ExternalSubcircuitDefinition[] {
  return project.externalSubcircuitDefinitions.filter(
    (definition) => matchGateExternalPins(symbolId, definition)?.ok,
  );
}

/** A Cell of the Project by its name, as SPICE compares names, or its ID. */
function projectCellNamed(
  project: CircuitProject,
  name: string,
): Cell | undefined {
  const folded = name.toLowerCase();
  const cells = project.documents.filter(isCell);
  return (
    cells.find((cell) => cell.netlist.name.toLowerCase() === folded) ??
    cells.find((cell) => cell.name.toLowerCase() === folded) ??
    cells.find((cell) => cell.id === name)
  );
}

/**
 * An external definition of the Project by its name, as SPICE compares
 * names, or its ID.
 */
function projectExternalNamed(
  project: CircuitProject,
  name: string,
): ExternalSubcircuitDefinition | undefined {
  const folded = name.toLowerCase();
  const definitions = project.externalSubcircuitDefinitions;
  return (
    definitions.find(
      (definition) => definition.name.toLowerCase() === folded,
    ) ?? definitions.find((definition) => definition.id === name)
  );
}

/** What a Library part would be bound to, and how it meets its Pins. */
interface PartImplementation {
  readonly binding:
    | { kind: "subcircuit"; childDocumentId: string }
    | { kind: "external-subcircuit"; definitionId: string };
  readonly match: GateCellPinMatch | undefined;
  readonly formalParameters: readonly { readonly name: string }[];
  /** The Cell's or definition's name, which the part shows (#2348). */
  readonly name: string;
}

/** A Cell a part drawn in `document` may call: never one that contains it. */
function cellImplementation(
  project: CircuitProject,
  document: SchematicDocument,
  instance: SchematicDocument["instances"][number],
  cell: Cell,
): PartImplementation {
  const gateName = instance.reference ?? instance.id;
  if (cellReaches(project, cell.id, document.id))
    throw new Error(
      cell.id === document.id
        ? `${gateName} is drawn in Cell ${cell.netlist.name}, which cannot call itself`
        : `Cell ${cell.netlist.name} contains Cell ${document.name}, where ${gateName} is drawn; a Cell cannot call itself`,
    );
  return {
    binding: { kind: "subcircuit", childDocumentId: cell.id },
    match: cellPinMatch(cell, instance.symbolId),
    formalParameters: cell.netlist.formalParameters,
    name: cell.netlist.name,
  };
}

function externalImplementation(
  instance: SchematicDocument["instances"][number],
  definition: ExternalSubcircuitDefinition,
): PartImplementation {
  return {
    binding: { kind: "external-subcircuit", definitionId: definition.id },
    match: matchGateExternalPins(instance.symbolId, definition),
    formalParameters: definition.formalParameters,
    name: definition.name,
  };
}

/**
 * The name of the Cell or external definition of its Project a part is
 * bound to, which it shows while bound (#2348).
 */
function boundDefinitionName(
  project: CircuitProject,
  instance: SchematicDocument["instances"][number],
): string | undefined {
  const binding = instance.netlist?.binding;
  if (binding?.kind === "subcircuit")
    return project.documents.find(
      (document) => document.id === binding.childDocumentId,
    )?.netlist?.name;
  if (binding?.kind === "external-subcircuit")
    return project.externalSubcircuitDefinitions.find(
      (definition) => definition.id === binding.definitionId,
    )?.name;
  return undefined;
}

/** A part's shown master name, taken away once it calls no definition. */
function clearedMasterNameEdits(
  project: CircuitProject,
  document: SchematicDocument,
  instance: SchematicDocument["instances"][number],
): DocumentEdits {
  return boundMasterNameEdits(
    document,
    instance,
    createProjectSymbolResolver(project, builtInSymbols),
    undefined,
    boundDefinitionName(project, instance),
  );
}

/**
 * Binds a Library part with a generated body to a transistor-level Cell of
 * its Project (#1450, #1689, #1878), or to one of its external definitions
 * (#1928). The part keeps its symbol and pins; its call goes to the
 * definition, Pin by name. Its own parameters give way to the definition's,
 * and a VDD or VSS Net it was given is cleared where the definition takes
 * that supply globally. A supply pin its variant draws keeps the Net its
 * wire gives it (#2337).
 */
function planGateCellBinding(
  project: CircuitProject,
  document: SchematicDocument,
  instance: SchematicDocument["instances"][number],
  netlist: NonNullable<SchematicDocument["instances"][number]["netlist"]>,
  implementation: PartImplementation,
  leading: DocumentEdits = [],
): ProjectStructureEdit[] {
  const { binding, match } = implementation;
  if (match && !match.ok) throw new Error(match.message);
  const supplies = new Set(match?.pins.map((pin) => pin.supply));
  const resolver = createProjectSymbolResolver(project, builtInSymbols);
  const symbol = resolver.resolve(instance.symbolId, instance.symbolVariantId);
  const drawn = new Set(symbol ? drawnPinNames(symbol) : []);
  const clearedSupplies: DocumentEdits = (["VDD", "VSS"] as const)
    .filter(
      (supply) =>
        !supplies.has(supply) &&
        !drawn.has(supply) &&
        document.nets.some((net) =>
          net.terminals.some(
            (terminal) =>
              terminal.instanceId === instance.id &&
              terminal.pinName === supply,
          ),
        ),
    )
    .map((supply) => ({
      kind: "set_property_terminal_net" as const,
      instanceId: instance.id,
      pinName: supply,
      netId: null,
    }));
  const documentEdits = [...leading, ...clearedSupplies];
  const kept = boundPartParameters(
    netlist.parameters,
    implementation.formalParameters,
  );
  const unset = Object.keys(netlist.parameters).filter(
    (parameter) => !Object.hasOwn(kept, parameter),
  );
  if (
    JSON.stringify(netlist.binding ?? null) !== JSON.stringify(binding) ||
    unset.length > 0
  )
    documentEdits.push({
      kind: "bulk_patch_instance_netlist",
      assignments: [
        {
          instanceId: instance.id,
          binding,
          ...(unset.length ? { unset } : {}),
        },
      ],
    });
  // The part shows what it calls, as a placed Cell does (#2348).
  documentEdits.push(
    ...boundMasterNameEdits(
      document,
      instance,
      resolver,
      implementation.name,
      boundDefinitionName(project, instance),
    ),
  );
  return documentEdits.length
    ? [transactDocument(project, document.id, documentEdits)]
    : [];
}

/**
 * Binds a part as planGateCellBinding does; a 2- or 3-input logic gate that
 * the definition's extra inputs do not fit grows to the input count that
 * fits, as its Properties Inputs choice would (#2849). It never drops an
 * input: a smaller count is named, for set-property inputs to choose.
 */
function planFittedGateBinding(
  project: CircuitProject,
  document: SchematicDocument,
  instance: SchematicDocument["instances"][number],
  implement: (
    part: SchematicDocument["instances"][number],
  ) => PartImplementation,
): ProjectStructureEdit[] {
  const implementation = implement(instance);
  const gate = logicGateInputInfo(instance.symbolId);
  if (implementation.match?.ok !== false || !gate)
    return planGateCellBinding(
      project,
      document,
      instance,
      instance.netlist!,
      implementation,
    );
  const resolver = createProjectSymbolResolver(project, builtInSymbols);
  for (const count of [2, 3, 4] as const) {
    if (count === gate.count) continue;
    const symbolId = logicGateSymbolId(gate.family, count);
    const fitted = { ...instance, symbolId };
    const fit = implement(fitted);
    if (!fit.match?.ok) continue;
    if (count < gate.count)
      throw new Error(
        `${implementation.match.message}. It fits a ${count}-input ${gate.family}: set-property {inputs: "${count}"} on ${instance.reference ?? instance.id} first`,
      );
    const variant =
      instance.symbolVariantId &&
      resolver.resolve(symbolId, instance.symbolVariantId)
        ? instance.symbolVariantId
        : undefined;
    const grow = {
      kind: "set_instance_symbol" as const,
      instanceId: instance.id,
      symbolId,
      ...(variant ? { symbolVariantId: variant } : {}),
    };
    return planGateCellBinding(
      project,
      document,
      fitted,
      fitted.netlist!,
      fit,
    ).map((edit) =>
      edit.kind === "transact_document" && edit.documentId === document.id
        ? { ...edit, edits: [grow, ...edit.edits] }
        : edit,
    );
  }
  return planGateCellBinding(
    project,
    document,
    instance,
    instance.netlist!,
    implementation,
  );
}

/**
 * Returns a chopper or magnetic part to how it is placed (#1928): no binding,
 * and its own parameters, at their defaults where it has none.
 */
function planClearDeviceBinding(
  project: CircuitProject,
  document: SchematicDocument,
  instance: SchematicDocument["instances"][number],
  device: DeviceDescriptor,
  binding: NonNullable<Instance["netlist"]>["binding"] | null = null,
): ProjectStructureEdit[] {
  const parameters = instance.netlist?.parameters ?? {};
  const own = new Set(
    device.parameters.map((parameter) => parameter.name.toLowerCase()),
  );
  const set = Object.fromEntries(
    device.parameters.flatMap((parameter) =>
      parameter.defaultValue !== undefined &&
      parameters[parameter.name] === undefined
        ? [[parameter.name, parameter.defaultValue]]
        : [],
    ),
  );
  const unset = Object.keys(parameters).filter(
    (name) => !own.has(name.toLowerCase()),
  );
  if (
    JSON.stringify(instance.netlist?.binding ?? null) ===
      JSON.stringify(binding ?? null) &&
    !Object.keys(set).length &&
    !unset.length
  )
    return [];
  return [
    transactDocument(project, document.id, [
      {
        kind: "bulk_patch_instance_netlist",
        assignments: [
          {
            instanceId: instance.id,
            binding: binding ?? null,
            ...(Object.keys(set).length ? { set } : {}),
            ...(unset.length ? { unset } : {}),
          },
        ],
      },
      ...clearedMasterNameEdits(project, document, instance),
    ]),
  ];
}

/**
 * Binds a plain resistor, capacitor or inductor to a model no reviewed PDK
 * binding covers (#2847): an external definition of its Project by that name,
 * whose ports it meets by name (1 and 2, A and B, a substrate). It is written
 * as an X call; its own value gives way to the definition's parameters. No
 * name returns it to its ideal primitive.
 */
function planPassiveExternalBinding(
  project: CircuitProject,
  document: SchematicDocument,
  instance: SchematicDocument["instances"][number],
  device: DeviceDescriptor,
  name: string,
  existing = projectExternalNamed(project, name),
): ProjectStructureEdit[] {
  if (!name)
    return planClearDeviceBinding(project, document, instance, device, {
      kind: "primitive",
      deviceClass: device.deviceClass,
    });
  // A reviewed PDK binding's substrate terminal goes with it.
  const binding = instance.netlist!.binding;
  const reviewed =
    binding?.kind === "external-subcircuit"
      ? matchingReviewedExternalDefinition(
          project,
          binding.definitionId,
          instance.symbolId,
        )
      : undefined;
  const leading = removedPropertyTerminalEdits(document, instance.id, reviewed);
  if (existing)
    return planGateCellBinding(
      project,
      document,
      instance,
      instance.netlist!,
      externalImplementation(instance, existing),
      leading,
    );
  // Its ports and body are the PDK's, which only the author knows: a GF180
  // ppolyf_u has a substrate port.
  const pins = spokenGatePins(instance.symbolId);
  throw new Error(
    projectCellNamed(project, name)
      ? `${name} is a Cell of this Project; a ${instance.symbolId} binds an external subcircuit or a reviewed PDK model. Place the Cell with place-cell and draw it as a ${instance.symbolId} with set-cell-symbol-artwork`
      : `${name} is neither a reviewed PDK model nor an external subcircuit of this Project. Declare it with apply-component-definition (.subckt ${name} ${pins.replace(" and ", " ")} …, a substrate port SUB, BULK or the next number where it has one), then set-model binds the ${instance.symbolId} to it`,
  );
}

/** Keep physical junction sizes and the finger count when the target's units or names change. */
function mosParameterOverrides(
  netlist: NonNullable<Instance["netlist"]>,
  source: DeviceDescriptor["parameters"] | undefined,
  target: DeviceDescriptor["parameters"],
): Record<string, string> {
  const sourceKey = source?.find((p) => p.displayRole === "finger-count")?.name;
  const targetKey = target.find((p) => p.displayRole === "finger-count")?.name;
  const junctions = convertMosJunctionOverrides(
    netlist.parameters,
    source,
    target,
  );
  if (!sourceKey || !targetKey || sourceKey === targetKey) return junctions;
  if (
    netlist.placementDefaults?.some((name) => name === sourceKey.toLowerCase())
  )
    return junctions;
  const entries = Object.entries(netlist.parameters);
  if (entries.some(([key]) => key.toLowerCase() === targetKey.toLowerCase()))
    return junctions;
  const stored = entries.find(
    ([key]) => key.toLowerCase() === sourceKey.toLowerCase(),
  );
  return stored ? { ...junctions, [targetKey]: stored[1] } : junctions;
}

function obsoleteMosPlacementParameters(
  netlist: NonNullable<Instance["netlist"]>,
  target: DeviceDescriptor["parameters"],
): Set<string> {
  const automatic = netlist.placementDefaults;
  if (!automatic) return new Set();
  return new Set(
    Object.entries(netlist.parameters)
      .filter(([key, value]) => {
        const name = key.toLowerCase();
        if (!automatic.some((key) => key === name)) return false;
        const nextDefault = target.find(
          (parameter) => parameter.name === name,
        )?.defaultValue;
        return nextDefault !== value;
      })
      .map(([key]) => key),
  );
}

/** A compatible stand-in the author can choose for this external reference. */
export function selectableGenericModel(
  project: CircuitProject,
  instance: Instance,
): string | undefined {
  const model = matchingGenericModelName(instance);
  return model && namesModelOutsideSources(instanceEvidence(project, instance))
    ? model
    : undefined;
}

/**
 * Switches a native device between its ordinary binding and one exact reviewed
 * external target without renaming the schematic Instance. Invocation prefixes
 * belong to the derived SPICE netlist, not to process/model authoring.
 */
export function planSetDeviceModelTarget(
  project: CircuitProject,
  documentId: string,
  instanceId: string,
  target: string | { externalDefinitionId: string },
  // The Process binds substrates by its own rule, which may name another Net.
  {
    substrateDefault = true,
    selectGeneric = false,
    transferPassiveValue = true,
  }: {
    substrateDefault?: boolean;
    selectGeneric?: boolean;
    transferPassiveValue?: boolean;
  } = {},
): ProjectStructureEdit[] {
  const document = requireDocument(project, documentId);
  const instance = document.instances.find(
    (candidate) => candidate.id === instanceId,
  );
  if (!instance?.netlist) {
    throw new Error(`Netlisted Instance does not exist: ${instanceId}`);
  }
  if (typeof target !== "string") {
    const device = deviceDescriptor(instance.symbolId);
    if (!device || !bindsExternalAsPassive(instance.symbolId))
      throw new Error(
        `${instance.symbolId} does not bind a passive external definition`,
      );
    const definition = project.externalSubcircuitDefinitions.find(
      ({ id }) => id === target.externalDefinitionId,
    );
    if (!definition)
      throw new Error(
        `External definition does not exist: ${target.externalDefinitionId}`,
      );
    return planPassiveExternalBinding(
      project,
      document,
      instance,
      device,
      definition.name,
      definition,
    );
  }
  const normalizedName = target.trim();
  const currentBinding = instance.netlist.binding;
  if (
    currentBinding?.kind === "model" &&
    currentBinding.name.toLowerCase() === normalizedName.toLowerCase()
  ) {
    if (hasCanvasGenericModel(instance)) return [];
    if (selectGeneric && selectableGenericModel(project, instance))
      return [
        transactDocument(project, documentId, [
          {
            kind: "bulk_patch_instance_netlist",
            assignments: [
              { instanceId, binding: { ...currentBinding, origin: "canvas" } },
            ],
          },
        ]),
      ];
  }
  const currentExternal =
    instance.netlist.binding?.kind === "external-subcircuit"
      ? matchingReviewedExternalDefinition(
          project,
          instance.netlist.binding.definitionId,
          instance.symbolId,
        )
      : undefined;
  // A part drawn with a block symbol returns to the symbol its reviewed
  // device is drawn with. A part drawn as a built-in device keeps its own:
  // clearing the model of a Var Cap bound to the varactor before #1298
  // leaves an ideal Var Cap, not a plain capacitor.
  const sourceSymbolId =
    currentExternal && !deviceDescriptor(instance.symbolId)
      ? currentExternal.binding.symbolId
      : instance.symbolId;
  const sourceDescriptor = deviceDescriptor(sourceSymbolId);
  // A Library logic gate has no device descriptor; its reviewed targets are
  // standard cells of its function, and clearing returns it to its ideal
  // body with that body's parameters (#1450). A flip-flop, op-amp or
  // comparator takes Cells of the Project alone, and clears the same way
  // (#1689, #1878).
  const gate = sourceDescriptor
    ? undefined
    : subcircuitDescriptor(sourceSymbolId, project);
  // A chopper or magnetic part calls a generated body as a Library part does,
  // and takes the same Cells and external definitions; clearing returns it
  // to how it is placed (#1928).
  const generatedBodyDevice =
    sourceDescriptor && bindsProjectCell(sourceSymbolId)
      ? sourceDescriptor
      : undefined;
  const gateTargets = gate
    ? reviewedExternalModelSuggestions(sourceSymbolId)
    : [];
  // A gate's target may be any standard cell, so that one of another
  // function is refused by name below.
  const targetBinding = normalizedName
    ? (reviewedExternalBindingForMaster(normalizedName) ??
      (gateTargets.length > 0
        ? standardCellBindingForMaster(normalizedName)
        : undefined))
    : undefined;
  if (
    (gate && (gateTargets.length > 0 || bindsProjectCell(sourceSymbolId))) ||
    generatedBodyDevice
  ) {
    // A Cell of the Project comes first: the Project defines that name.
    const cell = normalizedName
      ? projectCellNamed(project, normalizedName)
      : undefined;
    if (cell)
      return planFittedGateBinding(project, document, instance, (part) =>
        cellImplementation(project, document, part, cell),
      );
    // Then a reviewed standard cell, below, and then any other external
    // definition of the Project (#1928).
    const external =
      !targetBinding && normalizedName
        ? projectExternalNamed(project, normalizedName)
        : undefined;
    if (external)
      return planFittedGateBinding(project, document, instance, (part) =>
        externalImplementation(part, external),
      );
    // A generic block stands for a subcircuit of the reader's own: any name
    // a netlist can call is its master (#2445).
    if (
      !targetBinding &&
      normalizedName &&
      gate &&
      isGenericBlockTarget(gate.target)
    ) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(normalizedName))
        throw new Error(
          `${normalizedName} cannot name a subcircuit: use letters, digits and _, not starting with a digit`,
        );
      const body = builtInModelContract(normalizedName.toLowerCase());
      if (body && body.target !== gate.target)
        throw new Error(
          `${normalizedName} is the body of Analog Canvas's ${body.symbolId}; name the subcircuit ${instance.reference ?? instanceId} stands for otherwise`,
        );
      const binding = {
        kind: "unresolved-subcircuit" as const,
        name: normalizedName,
      };
      if (
        JSON.stringify(instance.netlist.binding ?? null) ===
        JSON.stringify(binding)
      )
        return [];
      return [
        transactDocument(project, documentId, [
          {
            kind: "bulk_patch_instance_netlist",
            assignments: [{ instanceId, binding }],
          },
          ...clearedMasterNameEdits(project, document, instance),
        ]),
      ];
    }
    if (!targetBinding && normalizedName) {
      const choices = [
        ...gateCellTargets(project, documentId, sourceSymbolId).map(
          (candidate) => candidate.netlist.name,
        ),
        ...gateExternalTargets(project, sourceSymbolId).map(
          (candidate) => candidate.name,
        ),
      ];
      throw new Error(
        gateTargets.length > 0
          ? `${normalizedName} is not a Cell or external subcircuit of this Project, nor a reviewed standard cell for ${sourceSymbolId}; use ${[...choices, ...gateTargets].join(", ")}`
          : `${normalizedName} is not a Cell or external subcircuit of this Project that fits ${sourceSymbolId}${choices.length > 0 ? `; use ${choices.join(", ")}` : ""}`,
      );
    }
    if (!targetBinding && generatedBodyDevice)
      return planClearDeviceBinding(
        project,
        document,
        instance,
        generatedBodyDevice,
      );
    if (!targetBinding && gate) {
      // The gate's VDD/VSS Nets are its own supply choice and stay.
      const binding = {
        kind: "unresolved-subcircuit" as const,
        name: placedSubcircuitTarget(gate.target),
      };
      if (
        JSON.stringify(instance.netlist.binding ?? null) ===
        JSON.stringify(binding)
      )
        return [];
      const defaults = builtInModelDefaults(binding.name);
      // A Delay Cell's formal names may overlap the formula's names, but
      // their meanings need not. Returning to the formula resets its contract.
      const resetDelay = sourceSymbolId === "delay-cell";
      const set = Object.fromEntries(
        Object.entries(defaults).filter(
          ([name]) =>
            resetDelay || instance.netlist!.parameters[name] === undefined,
        ),
      );
      const unset = resetDelay
        ? Object.keys(instance.netlist.parameters).filter(
            (name) => !Object.hasOwn(defaults, name),
          )
        : [];
      return [
        transactDocument(project, documentId, [
          {
            kind: "bulk_patch_instance_netlist",
            assignments: [
              {
                instanceId,
                binding,
                ...(Object.keys(set).length ? { set } : {}),
                ...(unset.length ? { unset } : {}),
              },
            ],
          },
          ...clearedMasterNameEdits(project, document, instance),
        ]),
      ];
    }
  } else if (
    sourceDescriptor &&
    !targetBinding &&
    bindsExternalAsPassive(sourceSymbolId) &&
    (normalizedName ||
      (instance.netlist.binding?.kind === "external-subcircuit" &&
        !currentExternal))
  ) {
    return planPassiveExternalBinding(
      project,
      document,
      instance,
      sourceDescriptor,
      normalizedName,
    );
  } else if (
    !sourceDescriptor ||
    (!targetBinding &&
      !currentExternal &&
      sourceDescriptor.targetPolicy !== "required-model")
  ) {
    throw new Error(
      "The selected device does not accept an explicit model target",
    );
  }

  if (targetBinding) {
    if (!reviewedExternalBindingSupportsSymbol(targetBinding, sourceSymbolId)) {
      throw new Error(
        `${normalizedName} is not compatible with the selected ${sourceSymbolId}: it is a ${targetBinding.symbolId} model. Place a ${targetBinding.symbolId} to use it.`,
      );
    }
    const sameNameDefinition = project.externalSubcircuitDefinitions.find(
      (definition) =>
        definition.name.toLowerCase() === normalizedName.toLowerCase(),
    );
    const ids = freshExternalDefinitionIds(project, normalizedName);
    const definition =
      sameNameDefinition ??
      ({
        id: ids.id,
        name: normalizedName,
        ...(targetBinding.invocationKind === "external-model" &&
        targetBinding.deviceClass === "diode"
          ? { nativeDeviceClass: "diode" as const }
          : {}),
        terminals: targetBinding.terminals.map((terminal, index) => ({
          id: ids.terminalId(index),
          name: terminal.targetName,
          direction: "passive" as const,
        })),
        formalParameters: targetBinding.parameters.map(
          capturedExternalParameter,
        ),
        interfaceStatus: "declared" as const,
      } satisfies ExternalSubcircuitDefinition);
    const verified = reviewedExternalDefinitionBinding(
      definition,
      sourceSymbolId,
    );
    if (!verified) {
      throw new Error(
        `Existing external definition ${definition.name} does not match its reviewed public terminal order`,
      );
    }
    const symbolId = sourceSymbolId;
    const documentEdits: DocumentEdits = removedPropertyTerminalEdits(
      document,
      instanceId,
      currentExternal,
      verified,
    );
    if (bindsExternalAsPassive(sourceSymbolId))
      documentEdits.push(
        ...clearedMasterNameEdits(project, document, instance),
      );
    if (instance.symbolId !== symbolId) {
      documentEdits.push({
        kind: "set_instance_symbol",
        instanceId,
        symbolId,
      });
    }
    const binding = {
      kind: "external-subcircuit" as const,
      definitionId: definition.id,
    };
    // The call contract also accepts an independent m on wrappers whose
    // own count controls mismatch. Keep it across process changes.
    const parameterNames = new Set(
      externalCallParameterContract(
        definition,
        verified,
        undefined,
      ).definitions.map((parameter) => parameter.name.toLowerCase()),
    );
    const sameTarget = currentExternal?.definition.id === definition.id;
    const samePassive = sameTarget && bindsExternalAsPassive(sourceSymbolId);
    const existingParameters = instance.netlist.parameters;
    const set: Record<string, string> = Object.fromEntries(
      verified.parameters.flatMap((parameter) =>
        !samePassive &&
        !hasReviewedParameter(parameter, existingParameters) &&
        parameter.defaultValue !== undefined &&
        verified.deviceClass !== "mos"
          ? [[parameter.name, parameter.defaultValue]]
          : [],
      ),
    );
    if (verified.deviceClass === "mos")
      Object.assign(
        set,
        mosParameterOverrides(
          instance.netlist,
          currentExternal?.binding.parameters ??
            instanceParameterContract(project, instance)?.definitions,
          verified.parameters,
        ),
      );
    if (
      transferPassiveValue &&
      (!currentBinding || currentBinding.kind === "primitive")
    )
      Object.assign(
        set,
        directResistanceChange(
          "",
          verified.masterName,
          instance.netlist.parameters,
        ),
      );
    // A size the device has no model at (SKY130's 16 V pair) is fitted by the
    // transaction that applies this edit (#1483, #1485).
    const obsolete = obsoleteMosPlacementParameters(
      instance.netlist,
      verified.parameters,
    );
    const sameMosTarget = verified.deviceClass === "mos" && sameTarget;
    const unset = Object.keys(instance.netlist.parameters).filter(
      (name) =>
        obsolete.has(name) ||
        (!sameMosTarget && !parameterNames.has(name.toLowerCase())),
    );
    if (
      JSON.stringify(instance.netlist.binding ?? null) !==
        JSON.stringify(binding) ||
      Object.keys(set).length > 0 ||
      unset.length > 0
    ) {
      documentEdits.push({
        kind: "bulk_patch_instance_netlist",
        assignments: [
          {
            instanceId,
            binding,
            ...(Object.keys(set).length ? { set } : {}),
            ...(unset.length ? { unset } : {}),
          },
        ],
      });
    }
    if (substrateDefault)
      documentEdits.push(
        ...substrateDefaultEdits(document, instanceId, verified),
      );
    if (documentEdits.length === 0) return [];
    return [
      ...(sameNameDefinition
        ? []
        : [
            {
              kind: "upsert_external_subcircuit_definition" as const,
              definition,
            },
          ]),
      transactDocument(project, documentId, documentEdits),
    ];
  }

  // Only a device reaches here: a gate's target is bound or cleared above.
  if (!sourceDescriptor) {
    throw new Error(
      "The selected device does not accept an explicit model target",
    );
  }
  const symbolId = sourceSymbolId;
  if (normalizedName && sourceDescriptor.targetPolicy !== "required-model") {
    throw new Error(
      `${symbolId} supports only the reviewed model suggestion in this release`,
    );
  }
  const binding =
    sourceDescriptor.targetPolicy === "required-model"
      ? normalizedName
        ? ({
            kind: "model",
            deviceClass: sourceDescriptor.deviceClass,
            name: normalizedName,
          } as const)
        : undefined
      : ({
          kind: "primitive",
          deviceClass: sourceDescriptor.deviceClass,
        } as const);
  const ordinaryParameters =
    instanceParameterContract(project, { symbolId, netlist: { binding } })
      ?.definitions ?? sourceDescriptor.parameters;
  const ordinaryParameterNames = new Set(
    ordinaryParameters.map((parameter) => parameter.name.toLowerCase()),
  );
  // Threshold variants share the same CDL instance parameters, including MR.
  const keepsIcs55Parameters =
    instance.netlist.binding?.kind === "model" &&
    ics55MosType(instance.netlist.binding.name) === sourceSymbolId &&
    ics55MosType(normalizedName) === sourceSymbolId;
  const set =
    sourceDescriptor.deviceClass === "mos"
      ? mosParameterOverrides(
          instance.netlist,
          currentExternal?.binding.parameters,
          ordinaryParameters,
        )
      : transferPassiveValue && currentExternal
        ? (directResistanceChange(
            currentExternal.binding.masterName,
            "",
            instance.netlist.parameters,
          ) ?? {})
        : {};
  const unset = keepsIcs55Parameters
    ? []
    : Object.keys(instance.netlist.parameters).filter(
        (name) => !ordinaryParameterNames.has(name.toLowerCase()),
      );
  const documentEdits: DocumentEdits = removedPropertyTerminalEdits(
    document,
    instanceId,
    currentExternal,
  );
  if (bindsExternalAsPassive(sourceSymbolId))
    documentEdits.push(...clearedMasterNameEdits(project, document, instance));
  if (instance.symbolId !== symbolId) {
    documentEdits.push({ kind: "set_instance_symbol", instanceId, symbolId });
  }
  if (
    JSON.stringify(instance.netlist.binding ?? null) !==
      JSON.stringify(binding ?? null) ||
    unset.length > 0
  ) {
    documentEdits.push({
      kind: "bulk_patch_instance_netlist",
      assignments: [
        {
          instanceId,
          binding: binding ?? null,
          ...(Object.keys(set).length ? { set } : {}),
          ...(unset.length ? { unset } : {}),
        },
      ],
    });
  }
  return documentEdits.length > 0
    ? [transactDocument(project, documentId, documentEdits)]
    : [];
}
