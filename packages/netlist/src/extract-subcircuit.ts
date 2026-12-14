// Calls to subcircuits: a hierarchy Cell, or an external subcircuit with the
// size and substrate checks of a reviewed PDK device.
import {
  drawnArtworkPins,
  foldNetName,
  routeEndpoints,
  cellCallerSupplyPins,
  isFrozenSnapshot,
} from "@icm/model";
import {
  cellSupplyCandidates,
  namesGroundSupply,
  namesNegativeSupply,
  terminalLocator,
} from "@icm/derived";
import type {
  CircuitProject,
  ExternalSubcircuitDefinition,
  Instance,
  SchematicDocument,
} from "@icm/model";
import {
  bindsProjectCell,
  libraryGateTerminals,
  matchGateCellPins,
  profileCallAlias,
  projectLengthToSky130Micrometres,
  deviceDescriptor,
  externalCallParameterContract,
  reviewedSize,
  reviewedSizeModelled,
  reviewedParameterIssues,
  type ExternalTerminalBindings,
  type GateCellPin,
  type PartTerminal,
  type ReviewedExternalDeviceBinding,
  type ReviewedExternalTerminalBinding,
  type ReviewedSize,
} from "@icm/devices";
import type { DesignNetlistInstance, NetlistDiagnostic } from "./ir.js";
import {
  type ResolvedDesignNetlistAnalysisOptions,
  isIdentifier,
  isMosGeometryParameter,
  compareText,
  diagnostic,
} from "./extract-common.js";
import { type CellNetContext, terminalNetName } from "./extract-nets.js";
import { switchPhaseNode } from "./extract-switch.js";
import type { CellInterface } from "./extract-interface.js";

/**
 * The Net of a gate's rail that no Net was chosen for, whether the gate calls
 * a standard cell or a Cell of the Project (#1450): the Cell's one drawn
 * supply of that domain, as an unbound gate's. A Cell that drew none took the
 * conventional supply before extraction; one that drew several is asked to
 * choose for the affected terminal.
 */
function autoRailNetName(
  document: SchematicDocument,
  instance: Instance,
  rail: "VDD" | "VSS",
  pinName: string,
  formalName: string,
  byName: boolean,
  context: CellNetContext,
  diagnostics: NetlistDiagnostic[],
  asked: Set<string>,
): string | null {
  const domain = rail === "VDD" ? "vdd" : "ground";
  const supply = cellSupplyCandidates(
    document,
    rail,
    context.logicalNets,
    byName ? pinName : undefined,
  );
  const drawn = supply.selected;
  const drawnName = drawn ? context.nameByNetId.get(drawn.id) : undefined;
  if (!drawnName && !asked.has(pinName)) {
    // Several standard-cell formals can share one editable supply Pin.
    asked.add(pinName);
    const candidates = supply.logicalNetIds
      .map((id) => context.logicalNets.byId.get(id)?.name ?? id)
      .sort(compareText);
    diagnostics.push({
      code: "MISSING_BLOCK_SUPPLY",
      severity: "error",
      documentId: document.id,
      primary: terminalLocator(document.id, instance.id, pinName),
      objectIds: [instance.id],
      message: `${instance.reference ?? instance.id}.${formalName} has no unambiguous ${rail} Net. ${candidates.length ? `Choose a Net in Properties from ${candidates.join(", ")}.` : `Choose a Net in Properties or draw a ${domain === "vdd" ? "positive supply" : "ground"}.`}`,
    });
  }
  return drawnName ?? null;
}

/**
 * The node a subcircuit call passes for one of a part's terminals: the clock
 * a chopper's label names (#1928), the rail of a supply no Net was chosen
 * for, or the terminal's own Net.
 */
function callTerminalNetName(
  document: SchematicDocument,
  instance: Instance,
  terminal: PartTerminal &
    Partial<
      Pick<
        ReviewedExternalTerminalBinding,
        "interaction" | "role" | "targetName"
      >
    > &
    Partial<Pick<GateCellPin, "portName">> & { byName?: true },
  context: CellNetContext,
  options: ResolvedDesignNetlistAnalysisOptions,
  diagnostics: NetlistDiagnostic[],
  railsAsked: Set<string>,
  memberId?: string,
): string | null {
  if (terminal.clock)
    return switchPhaseNode(document, instance, context, options, diagnostics);
  if (
    terminal.supply &&
    !context.netByTerminal.has(`${instance.id}\u0000${terminal.pinName}`)
  )
    return autoRailNetName(
      document,
      instance,
      terminal.supply,
      terminal.pinName,
      terminal.targetName ?? terminal.portName ?? terminal.pinName,
      !!terminal.byName,
      context,
      diagnostics,
      railsAsked,
    );
  return terminalNetName(
    document,
    instance,
    terminal.pinName,
    context,
    diagnostics,
    memberId,
    terminal.interaction === "property"
      ? terminal.role === "substrate"
        ? "Substrate"
        : (terminal.targetName ?? terminal.pinName)
      : undefined,
  );
}

export function extractHierarchyInstance(
  document: SchematicDocument,
  instance: Instance,
  documentsById: Map<string, SchematicDocument>,
  interfaces: ReadonlyMap<string, CellInterface>,
  cellNameByDocumentId: ReadonlyMap<string, string>,
  context: CellNetContext,
  options: ResolvedDesignNetlistAnalysisOptions,
  diagnostics: NetlistDiagnostic[],
): DesignNetlistInstance | null {
  const netlist = instance.netlist;
  const binding = netlist?.binding;
  if (!netlist || binding?.kind !== "subcircuit") return null;
  if (!isIdentifier(instance.reference!)) {
    diagnostic(
      diagnostics,
      document.id,
      "INVALID_INSTANCE_REFERENCE",
      `Instance reference is outside the portable identifier subset: ${instance.reference!}`,
      [instance.id],
    );
  }
  for (const parameter of Object.keys(netlist.parameters)) {
    if (!isIdentifier(parameter)) {
      diagnostic(
        diagnostics,
        document.id,
        "INVALID_PARAMETER_NAME",
        `Parameter name is outside the portable identifier subset: ${parameter}`,
        [instance.id],
      );
    }
  }
  const child = documentsById.get(binding.childDocumentId);
  if (!child?.netlist) {
    diagnostic(
      diagnostics,
      document.id,
      "MISSING_CHILD_INTERFACE",
      `Hierarchy instance ${instance.reference!} has no resolved child netlist interface`,
      [instance.id, binding.childDocumentId],
    );
    return null;
  }
  validateFormalParameterOverrides(
    document,
    instance,
    child.netlist.formalParameters,
    diagnostics,
  );
  // Callers and definitions share the authored interface, including its order.
  const childDraft = interfaces.get(child.id)!;
  const childPorts = childDraft.authored.ports;
  // A Library gate bound to the Cell keeps its own pins, and meets the
  // Cell's Pins by name (#1450).
  const gate = bindsProjectCell(instance.symbolId)
    ? matchGateCellPins(instance.symbolId, {
        name: child.netlist.name,
        portNames: childPorts.map((port) => port.name),
      })
    : undefined;
  const reference = instance.reference ?? instance.id;
  if (gate && !gate.ok)
    diagnostic(
      diagnostics,
      document.id,
      "GATE_CELL_PIN_MISMATCH",
      `${gate.message}. ${reference} is bound to it: fix the Cell's Pins, or clear ${reference}'s model`,
      [instance.id, child.id],
    );
  const railsAsked = new Set<string>();
  // A Cell Pin its custom block maps to a property supply takes the Net
  // chosen in Properties, else that rail, as a Circuit Component's does; so
  // does one the Cell draws as a supply while the block hides it, first
  // taking the Net of its own name (#2855).
  const supplies = new Map(
    cellCallerSupplyPins({ documents: [child] }, instance).map((pin) => [
      pin.terminalId,
      pin,
    ]),
  );
  const properties = new Set<string>();
  if (gate) {
    const partPins = libraryGateTerminals(instance.symbolId);
    for (const pin of gate.pins)
      if (
        pin.supply &&
        !partPins.some(({ pinName }) => pinName === pin.pinName)
      )
        properties.add(pin.pinName);
  } else {
    for (const port of childPorts)
      if (supplies.has(port.id)) properties.add(port.name);
    const artwork = child.presentation.cellSymbol?.artwork;
    if (artwork) {
      const drawn = drawnArtworkPins(artwork.symbol, instance.symbolVariantId);
      for (const mapping of artwork.terminals) {
        if (!("pinName" in mapping) || drawn.has(mapping.pinName)) continue;
        const port = childPorts.find(({ id }) => id === mapping.terminalId);
        if (port) properties.add(port.name);
      }
    }
  }
  validatePropertyConnections(document, instance, properties, diagnostics);
  const nodes = childPorts.map((port) => {
    const member = childDraft.scalarByName.get(port.key);
    const supply = member?.memberId ? undefined : supplies.get(port.id);
    const pin = gate
      ? gate.pins.find((item) => item.portName === port.name)
      : {
          pinName: member?.aggregateName ?? port.name,
          ...(properties.has(member?.aggregateName ?? port.name)
            ? { interaction: "property" as const }
            : {}),
          ...(supply
            ? {
                supply: supply.supply,
                ...(supply.byName ? { byName: true as const } : {}),
              }
            : {}),
        };
    // Strict extraction rejects the accompanying error. Authoring keeps an
    // explicit non-executable slot rather than shifting positional arguments.
    const netName = !pin
      ? null
      : callTerminalNetName(
          document,
          instance,
          pin,
          context,
          options,
          diagnostics,
          railsAsked,
          member?.memberId,
        );
    const formalId =
      member && childDraft.rowByName.get(foldNetName(member.aggregateName));
    return {
      pinName: port.name,
      ...(options.includeSourceTerminals && formalId && member && pin
        ? {
            sourceTerminal: {
              id: formalId,
              name: member.aggregateName,
              memberId: member.memberId ?? formalId,
              canvasPinName: pin.pinName,
              ...(member.memberId ? { canvasMemberId: member.memberId } : {}),
            },
          }
        : {}),
      ...(gate && pin && !member?.memberId && pin.pinName !== port.name
        ? { canvasPinName: pin.pinName }
        : {}),
      netName: netName ?? `<unconnected:${port.name}>`,
    };
  });
  interfaces.get(document.id)!.childByCaller.set(instance.id, child.id);
  return {
    id: instance.id,
    reference: instance.reference!,
    invocationKind: "subcircuit",
    deviceClass: "hierarchical",
    target: cellNameByDocumentId.get(child.id) ?? child.netlist.name,
    nodes,
    parameters: Object.entries(netlist.parameters)
      .sort(([a], [b]) => compareText(a, b))
      .map(([name, rawValue]) => ({ name, rawValue })),
  };
}

function validateFormalParameterOverrides(
  document: SchematicDocument,
  instance: Instance,
  formalParameters: readonly {
    name: string;
    defaultValue?: string | undefined;
  }[],
  diagnostics: NetlistDiagnostic[],
  options: {
    allowAdditional?: boolean;
    acceptedParameters?: readonly { name: string }[];
    allowModelDefaultMosGeometry?: boolean;
  } = {},
): void {
  const parameters = instance.netlist?.parameters ?? {};
  const accepted = new Set(
    (options.acceptedParameters ?? formalParameters).map(({ name }) =>
      name.toLowerCase(),
    ),
  );
  for (const name of Object.keys(parameters)) {
    if (options.allowAdditional || accepted.has(name.toLowerCase())) continue;
    diagnostic(
      diagnostics,
      document.id,
      "UNKNOWN_SUBCIRCUIT_PARAMETER",
      `Instance ${instance.reference ?? instance.id} sets unknown formal parameter ${name}`,
      [instance.id],
      "error",
      name,
    );
  }
  for (const formal of formalParameters) {
    if (
      formal.defaultValue !== undefined ||
      (options.allowModelDefaultMosGeometry &&
        isMosGeometryParameter(formal.name)) ||
      Object.keys(parameters).some(
        (name) => name.toLowerCase() === formal.name.toLowerCase(),
      )
    ) {
      continue;
    }
    diagnostic(
      diagnostics,
      document.id,
      "MISSING_REQUIRED_SUBCIRCUIT_PARAMETER",
      `Instance ${instance.reference ?? instance.id} must override formal parameter ${formal.name}`,
      [instance.id],
    );
  }
}

export interface ExternalSubcircuitCall {
  readonly definition: ExternalSubcircuitDefinition;
  readonly binding: ExternalTerminalBindings;
}

interface IndexedSubcircuitDocumentPins {
  readonly nets: SchematicDocument["nets"];
  readonly routes: SchematicDocument["routes"];
  readonly noConnects: SchematicDocument["noConnects"];
  readonly netPinsByInstanceId: ReadonlyMap<string, ReadonlySet<string>>;
  readonly routePinsByInstanceId: ReadonlyMap<
    string,
    readonly { readonly pinName: string; readonly routeId: string }[]
  >;
  readonly noConnectsByInstanceId: ReadonlyMap<
    string,
    readonly { readonly pinName: string; readonly noConnectId: string }[]
  >;
}

const subcircuitDocumentPinIndexCache = new WeakMap<
  SchematicDocument,
  IndexedSubcircuitDocumentPins
>();

function subcircuitDocumentPinIndex(
  document: SchematicDocument,
): IndexedSubcircuitDocumentPins {
  const frozen = isFrozenSnapshot(document);
  const cached = frozen
    ? subcircuitDocumentPinIndexCache.get(document)
    : undefined;
  if (
    cached &&
    cached.nets === document.nets &&
    cached.routes === document.routes &&
    cached.noConnects === document.noConnects
  ) {
    return cached;
  }
  const netPinsByInstanceId = new Map<string, Set<string>>();
  for (const net of document.nets) {
    for (const terminal of net.terminals) {
      let pins = netPinsByInstanceId.get(terminal.instanceId);
      if (!pins) {
        pins = new Set<string>();
        netPinsByInstanceId.set(terminal.instanceId, pins);
      }
      pins.add(terminal.pinName);
    }
  }
  const routePinsByInstanceId = new Map<
    string,
    { pinName: string; routeId: string }[]
  >();
  for (const route of document.routes) {
    for (const endpoint of routeEndpoints(route)) {
      if (endpoint.kind !== "terminal") continue;
      let entries = routePinsByInstanceId.get(endpoint.instanceId);
      if (!entries) {
        entries = [];
        routePinsByInstanceId.set(endpoint.instanceId, entries);
      }
      entries.push({ pinName: endpoint.pinName, routeId: route.id });
    }
  }
  const noConnectsByInstanceId = new Map<
    string,
    { pinName: string; noConnectId: string }[]
  >();
  for (const noConnect of document.noConnects) {
    let entries = noConnectsByInstanceId.get(noConnect.endpoint.instanceId);
    if (!entries) {
      entries = [];
      noConnectsByInstanceId.set(noConnect.endpoint.instanceId, entries);
    }
    entries.push({
      pinName: noConnect.endpoint.pinName,
      noConnectId: noConnect.id,
    });
  }
  const built: IndexedSubcircuitDocumentPins = {
    nets: document.nets,
    routes: document.routes,
    noConnects: document.noConnects,
    netPinsByInstanceId,
    routePinsByInstanceId,
    noConnectsByInstanceId,
  };
  if (frozen) subcircuitDocumentPinIndexCache.set(document, built);
  return built;
}

/** A property selection uses ordinary Net membership; it has no canvas endpoint. */
function validatePropertyConnections(
  document: SchematicDocument,
  instance: Instance,
  pins: ReadonlySet<string>,
  diagnostics: NetlistDiagnostic[],
): void {
  if (!pins.size) return;
  const report = (pin: string, id: string, code: string, message: string) => {
    diagnostics.push({
      code,
      severity: "error",
      documentId: document.id,
      objectIds: [instance.id, id],
      primary: terminalLocator(document.id, instance.id, pin),
      message: `Property-only terminal ${instance.reference ?? instance.id}.${pin} ${message}`,
    });
  };
  const index = subcircuitDocumentPinIndex(document);
  for (const { pinName, routeId } of index.routePinsByInstanceId.get(
    instance.id,
  ) ?? [])
    if (pins.has(pinName))
      report(
        pinName,
        routeId,
        "PROPERTY_TERMINAL_ON_CANVAS",
        "cannot be a Route endpoint",
      );
  for (const { pinName, noConnectId } of index.noConnectsByInstanceId.get(
    instance.id,
  ) ?? [])
    if (pins.has(pinName))
      report(
        pinName,
        noConnectId,
        "PROPERTY_TERMINAL_NO_CONNECT",
        "requires an existing Net selection",
      );
}

export function extractExternalSubcircuitInstance(
  project: CircuitProject,
  document: SchematicDocument,
  instance: Instance,
  call: ExternalSubcircuitCall | undefined,
  context: CellNetContext,
  options: ResolvedDesignNetlistAnalysisOptions,
  diagnostics: NetlistDiagnostic[],
): DesignNetlistInstance | null {
  const netlist = instance.netlist;
  if (!netlist || netlist.binding?.kind !== "external-subcircuit") return null;
  if (!call) {
    diagnostic(
      diagnostics,
      document.id,
      "MISSING_EXTERNAL_SUBCIRCUIT_INTERFACE",
      `External subcircuit definition ${netlist.binding.definitionId} is unavailable`,
      [instance.id, netlist.binding.definitionId],
    );
    return null;
  }
  const {
    definition,
    binding: { reviewed, gate, terminals, pinNames },
  } = call;
  const targetMosGeometry =
    options.allowModelDefaultMosGeometry && reviewed?.deviceClass === "mos";
  if (!isIdentifier(instance.reference!) || !isIdentifier(definition.name)) {
    diagnostic(
      diagnostics,
      document.id,
      "INVALID_SUBCIRCUIT_IDENTIFIER",
      `External subcircuit ${instance.reference!} or target ${definition.name} is outside the portable identifier subset`,
      [instance.id, definition.id],
    );
  }
  const contract = externalCallParameterContract(
    definition,
    reviewed,
    deviceDescriptor(instance.symbolId, project),
  );
  validateFormalParameterOverrides(
    document,
    instance,
    definition.formalParameters.filter(
      (formal) =>
        !formal.optional &&
        !reviewed?.parameters.some(
          (parameter) =>
            !parameter.required &&
            parameter.name.toLowerCase() === formal.name.toLowerCase(),
        ),
    ),
    diagnostics,
    {
      allowAdditional: contract.open,
      acceptedParameters: contract.definitions,
      allowModelDefaultMosGeometry: targetMosGeometry,
    },
  );
  if (gate && !gate.ok) {
    const reference = instance.reference ?? instance.id;
    diagnostic(
      diagnostics,
      document.id,
      "GATE_CELL_PIN_MISMATCH",
      `${gate.message}. ${reference} is bound to it: fix its ports, or clear ${reference}'s model`,
      [instance.id, definition.id],
    );
  }
  const allowedPins = new Set(pinNames);
  const pinIndex = subcircuitDocumentPinIndex(document);
  const referencedPins = new Set<string>(
    pinIndex.netPinsByInstanceId.get(instance.id),
  );
  const refLabel = instance.reference ?? instance.id;
  for (const { pinName } of pinIndex.routePinsByInstanceId.get(instance.id) ??
    [])
    referencedPins.add(pinName);
  for (const pinName of referencedPins) {
    if (allowedPins.has(pinName)) continue;
    diagnostic(
      diagnostics,
      document.id,
      "UNKNOWN_EXTERNAL_SUBCIRCUIT_PIN",
      `External subcircuit ${refLabel} references unknown formal terminal ${pinName}`,
      [instance.id, definition.id],
    );
  }
  validatePropertyConnections(
    document,
    instance,
    new Set(
      terminals
        .filter((t) => t.interaction === "property")
        .map((t) => t.pinName),
    ),
    diagnostics,
  );
  const railsAsked = new Set<string>();
  // A bus terminal is one node per member, in member order, as a bus Cell
  // Pin is (#2728).
  const declared = options.includeSourceTerminals
    ? new Map(definition.terminals.map((pin) => [pin.name, pin]))
    : undefined;
  const nodes = terminals.flatMap((terminal, index) =>
    (terminal.members ?? [undefined]).map((member) => {
      const netName = callTerminalNetName(
        document,
        instance,
        terminal,
        context,
        options,
        diagnostics,
        railsAsked,
        member?.id,
      );
      const pinName = member?.name ?? terminal.targetName;
      // A reviewed interface has already matched the definition in order.
      // Native Spectre interfaces can have distinct terminals P and p.
      const source =
        declared &&
        (reviewed
          ? definition.terminals[index]
          : declared.get(terminal.targetName));
      return {
        pinName,
        ...(options.includeSourceTerminals && source
          ? {
              sourceTerminal: {
                id: source.id,
                name: source.name,
                memberId: member?.id ?? source.id,
                canvasPinName: terminal.pinName,
                ...(member ? { canvasMemberId: member.id } : {}),
              },
            }
          : {}),
        ...(!member && terminal.targetName !== terminal.pinName
          ? { canvasPinName: terminal.pinName }
          : {}),
        netName: netName ?? `<unconnected:${pinName}>`,
      };
    }),
  );
  if (reviewed)
    reportSubstrateTerminals(
      document,
      instance,
      reviewed,
      nodes,
      context,
      diagnostics,
    );
  // The source satisfies its own formal parameters before EDA Source projects
  // the overrides that will reach the native target.
  const defaults = targetMosGeometry ? netlist.placementDefaults : undefined;
  const projectedValues = defaults
    ? Object.fromEntries(
        Object.entries(netlist.parameters).filter(
          ([name]) => !defaults.some((key) => key === name.toLowerCase()),
        ),
      )
    : netlist.parameters;
  const parameters = Object.entries(projectedValues);
  const fixed = reviewed?.fixedParameters ?? [];
  if (targetMosGeometry)
    for (const [name] of parameters)
      if (
        isMosGeometryParameter(name) &&
        fixed.some(
          (parameter) => parameter.name.toLowerCase() === name.toLowerCase(),
        )
      )
        diagnostic(
          diagnostics,
          document.id,
          "FIXED_MOS_GEOMETRY_OVERRIDE",
          `Instance ${instance.reference ?? instance.id} sets ${name} on fixed-geometry model ${definition.name}`,
          [instance.id],
          "error",
          name,
        );
  const projectedParameters = reviewed
    ? [
        ...fixed
          .filter(
            ({ name }) => !targetMosGeometry || !isMosGeometryParameter(name),
          )
          .map(({ name, value }) => ({ name, rawValue: value })),
        ...reviewed.parameters
          .toSorted((left, right) => left.spiceOrder - right.spiceOrder)
          .flatMap((parameter) => {
            const entry = parameters.find(
              ([name]) => name.toLowerCase() === parameter.name.toLowerCase(),
            );
            if (!entry) return [];
            let rawValue = entry[1];
            if (parameter.targetUnit === "micrometre") {
              try {
                rawValue = projectLengthToSky130Micrometres(rawValue);
              } catch (error) {
                diagnostic(
                  diagnostics,
                  document.id,
                  "INVALID_REVIEWED_GEOMETRY",
                  error instanceof Error ? error.message : String(error),
                  [instance.id],
                );
                return [];
              }
            }
            const alias = parameter.profileCall;
            if (
              alias &&
              parameters.some(([key]) => key.toLowerCase() === alias.name)
            ) {
              diagnostic(
                diagnostics,
                document.id,
                "MODEL_CALL_PARAMETER_CONFLICT",
                `${refLabel} supplies both ${parameter.name} and ${alias.name} for the same wrapper parameter. Keep one and use m for independent parallel copies.`,
                [instance.id],
                "error",
                parameter.name,
              );
            }
            const keyword = profileCallAlias(
              parameter,
              options.simulationProfileId,
            );
            return [
              {
                name: parameter.name,
                rawValue,
                ...(keyword ? { callName: keyword.name } : {}),
              },
            ];
          }),
        ...parameters
          .filter(
            ([name]) =>
              ![...reviewed.parameters, ...fixed].some(
                (parameter) =>
                  parameter.name.toLowerCase() === name.toLowerCase(),
              ),
          )
          .sort(([a], [b]) => compareText(a, b))
          .map(([name, rawValue]) => ({ name, rawValue })),
      ]
    : parameters
        .sort(([a], [b]) => compareText(a, b))
        .map(([name, rawValue]) => ({ name, rawValue }));
  // A device its library models only at a few sizes runs at no other (#1483).
  if (
    reviewed?.modelledSizes &&
    reviewedSizeModelled(reviewed, projectedValues) === false
  ) {
    const size = reviewedSize(reviewed, projectedValues);
    const shown = (value: ReviewedSize | undefined) =>
      value?.metres === undefined
        ? (value?.text ?? "its default")
        : micrometres(value.metres);
    diagnostic(
      diagnostics,
      document.id,
      "REVIEWED_SIZE_UNMODELLED",
      `${instance.reference!} is W ${shown(size.width)}, L ${shown(size.length)}, a size ${definition.name} has no model for: its library models it only at ${reviewed.modelledSizes.description}, so the simulation stops at this line. Give it one of those sizes.`,
      [instance.id],
      "warning",
    );
  }
  for (const issue of reviewed
    ? reviewedParameterIssues(
        reviewed,
        projectedValues,
        instance.reference ?? instance.id,
      )
    : []) {
    const layoutOnly = issue.code === "REVIEWED_PCELL_GUIDANCE";
    diagnostic(
      diagnostics,
      document.id,
      issue.code,
      issue.message,
      [instance.id],
      layoutOnly ? "info" : definition.nativeDeviceClass ? "error" : "warning",
      issue.parameter,
      layoutOnly ? false : undefined,
    );
  }
  return {
    id: instance.id,
    reference: instance.reference!,
    invocationKind: definition.nativeDeviceClass ? "primitive" : "subcircuit",
    ...(reviewed ? { reviewedExternalBindingId: reviewed.id } : {}),
    deviceClass: definition.nativeDeviceClass ?? "hierarchical",
    target: definition.name,
    nodes,
    parameters: projectedParameters,
  };
}

const micrometres = (metres: number) =>
  `${Number((metres / 1e-6).toPrecision(6))} µm`;

/** What REVIEWED_SIZE_OUT_OF_RANGE says of one size (#1474). */

/** A Net named as a Cell's substrate: SUB, VSUB, ASUB, DSUB, PSUB. */
const SUBSTRATE_NAME = /^[adp]?v?sub[a-z0-9_]*$/iu;

/**
 * A Net named as a Cell's lowest supply: ground or substrate by name, or a
 * negative rail by the same rule the Process reads (VSS, AVSS, VEE, VNEG), so
 * a substrate bound to the Cell's negative supply is never reported here.
 */
const namesLowestSupply = (name: string) =>
  namesGroundSupply(name) ||
  SUBSTRATE_NAME.test(name.trim()) ||
  namesNegativeSupply(name);

/**
 * A terminal the PDK ties to the p-substrate belongs on ground or the lowest
 * supply (#1314). A SKY130 vertical PNP's collector is the substrate: drawn
 * as a current-mirror load, it exported ready, verified clean, and a run put
 * the mirror's output at 0.93 V where the textbook mirror sits near
 * VDD - V_EB. The same holds for a substrate property terminal bound to a
 * signal Net.
 */
function reportSubstrateTerminals(
  document: SchematicDocument,
  instance: Instance,
  reviewed: ReviewedExternalDeviceBinding,
  nodes: readonly { pinName: string; netName: string }[],
  context: CellNetContext,
  diagnostics: NetlistDiagnostic[],
): void {
  const ground = context.nameByAuthoredName.get(foldNetName("0")) ?? "0";
  for (const terminal of reviewed.terminals) {
    if (terminal.role !== "substrate") continue;
    const node = nodes.find((item) => item.pinName === terminal.targetName);
    if (
      !node ||
      node.netName.startsWith("<unconnected:") ||
      node.netName === ground ||
      node.netName === "0" ||
      namesLowestSupply(node.netName)
    )
      continue;
    const reference = instance.reference ?? instance.id;
    diagnostic(
      diagnostics,
      document.id,
      "PDK_SUBSTRATE_TERMINAL",
      reviewed.symbolId === "pnp" && terminal.pinName === "C"
        ? `${reference}'s collector is the p-substrate of ${reviewed.masterName} and belongs on ground or the lowest supply; it is on ${node.netName}. Use it as a diode, or with its collector grounded`
        : `${reference}.${terminal.pinName} is the p-substrate of ${reviewed.masterName} and belongs on ground or the lowest supply; it is on ${node.netName}`,
      [instance.id],
      "warning",
    );
  }
}
