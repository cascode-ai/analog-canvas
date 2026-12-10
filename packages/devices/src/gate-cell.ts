// A Library part with a generated body (logic gate, D flip-flop, Delay Cell,
// op-amp, comparator, signal or analog block, crystal, chopper, SPDT,
// T-coil, transformer, centre-tapped inductor) implemented by a Cell or an external
// definition of its Project: the part keeps its symbol, and its call goes to
// that subcircuit, Pin by name.
import {
  cellPinsByUsualName,
  circuitComponentTerminals,
  foldNetName,
  partPinNameSets,
  projectCellInterface,
  type CircuitProject,
  type ComponentDefinition,
  type ExternalSubcircuitDefinition,
  type SchematicDocument,
} from "@icm/model";

import type { DeviceDescriptor } from "./contract.js";
import { drawnMagneticNetwork } from "./drawn-magnetic.js";
import {
  callsClockedSwitchBody,
  drawnSwitchControl,
} from "./drawn-switch-control.js";
import {
  DIFFERENTIAL_COMPARATOR_TARGET,
  callsIdealComparatorBody,
  placedSubcircuitTarget,
} from "./ideal-comparator.js";
import { OPAMP_TARGET } from "./ideal-opamp.js";
import type { ParameterOwner } from "./instance-parameters.js";
import { deviceDescriptor, subcircuitDescriptor } from "./registry.js";
import {
  isLibraryLogicGate,
  reviewedExternalDefinitionBinding,
  type ReviewedExternalDeviceBinding,
  type ReviewedExternalTerminalBinding,
} from "./reviewed-external.js";

/** The Library D flip-flops, which a Cell implements as it does a gate. */
const CELL_FLIP_FLOPS: ReadonlySet<string> = new Set([
  "d-flip-flop",
  "d-flip-flop-q",
  "d-flip-flop-reset",
]);

/**
 * The Library op-amps and comparators, by the target their symbols name,
 * which a Cell implements as it does a gate (#1878).
 */
const CELL_AMPLIFIERS: ReadonlyMap<string, string> = new Map([
  [OPAMP_TARGET, "op-amp"],
  ["opamp_differential", "op-amp"],
  ["opamp_compensated", "op-amp"],
  ["opamp_enable", "op-amp"],
  ["opamp_bias", "op-amp"],
  ["single_to_diff_amplifier", "amplifier"],
  ["differential_video_amplifier", "amplifier"],
  ["differential_line_driver", "line driver"],
  ["fully_differential_transconductance", "transconductor"],
  ["comparator", "comparator"],
  [DIFFERENTIAL_COMPARATOR_TARGET, "comparator"],
]);

const amplifierKind = (symbolId: string) =>
  CELL_AMPLIFIERS.get(subcircuitDescriptor(symbolId)?.target ?? "");

/**
 * A drawn device whose call goes to a generated body, as a Library part's
 * does: the switches of a chopper or SPDT, or the coupled windings of a
 * T-coil, transformer or centre-tapped inductor (#1928).
 */
function generatedBodyDevice(symbolId: string): DeviceDescriptor | undefined {
  const device = deviceDescriptor(symbolId);
  return device &&
    (callsClockedSwitchBody(drawnSwitchControl(device)) ||
      drawnMagneticNetwork(device))
    ? device
    : undefined;
}

/** A passive or winding, which a subcircuit with a substrate may implement. */
const isPassiveOrWinding = (symbolId: string) => {
  const deviceClass = deviceDescriptor(symbolId)?.deviceClass;
  return (
    deviceClass === "resistor" ||
    deviceClass === "capacitor" ||
    deviceClass === "inductor"
  );
};

/**
 * A plain resistor, capacitor or inductor, which an external definition of
 * its Project may implement as it does a Library part (#2847): the part keeps
 * its symbol and meets the definition's ports by name.
 */
export function bindsExternalAsPassive(symbolId: string): boolean {
  return (
    isPassiveOrWinding(symbolId) &&
    symbolId !== "variable-capacitor" &&
    !generatedBodyDevice(symbolId)
  );
}

/**
 * Whether a Library symbol keeps its look while a Cell of its Project
 * implements it: every Library part whose call goes to a generated body,
 * the chopper and the magnetic parts too (#1928).
 */
export function bindsProjectCell(symbolId: string): boolean {
  return (
    subcircuitDescriptor(symbolId) !== undefined ||
    generatedBodyDevice(symbolId) !== undefined
  );
}

/**
 * Whether a part bound to an external definition meets its ports by the
 * Library part's Pins (#1928). A Circuit Component of the Project that takes
 * a Library symbol's id is drawn with its definition's own terminals.
 */
export function bindsExternalByPartPins(
  project: Partial<Pick<CircuitProject, "componentDefinitions">>,
  symbolId: string,
): boolean {
  return (
    (bindsProjectCell(symbolId) || bindsExternalAsPassive(symbolId)) &&
    !project.componentDefinitions?.some(
      (component) =>
        component.symbol.id === symbolId && component.circuitBinding,
    )
  );
}

/**
 * Whether a symbol draws a Library part with a generated body: the Library's
 * own, or a Project's captured copy that still names that body. A component
 * whose subcircuit names another master calls the author's own.
 */
export function isLibraryPart(
  project: Partial<Pick<CircuitProject, "componentDefinitions">>,
  symbolId: string,
): boolean {
  const library = subcircuitDescriptor(symbolId);
  const placed = subcircuitDescriptor(
    symbolId,
    project.componentDefinitions
      ? { componentDefinitions: project.componentDefinitions }
      : undefined,
  );
  return (
    library !== undefined &&
    placed?.target.toLowerCase() === library.target.toLowerCase()
  );
}

/**
 * Whose name a part's call reaches (#1928): `bound`, the author's Cell or
 * external definition it is bound to by identity; `component`, a User
 * Component's or imported block's own subcircuit, by name; `library`, for a
 * Library part, magnetic device or the chopper, a generated body or a master
 * of the reader's libraries, never the author's by name.
 */
export function callOwner(
  project: Partial<Pick<CircuitProject, "componentDefinitions">>,
  instance: ParameterOwner,
): "bound" | "component" | "library" {
  const kind = instance.netlist?.binding?.kind;
  if (kind === "subcircuit" || kind === "external-subcircuit") return "bound";
  return kind === "unresolved-subcircuit" &&
    !isLibraryPart(project, instance.symbolId)
    ? "component"
    : "library";
}

/**
 * The parameters a part keeps once bound to a Cell or external definition:
 * those it declares. The body's own (an adder's signs, a gate's vt) give way
 * (#1450, #1928).
 */
export function boundPartParameters(
  parameters: Readonly<Record<string, string>>,
  formalParameters: readonly { readonly name: string }[],
): Record<string, string> {
  const formals = new Set(
    formalParameters.map((formal) => formal.name.toLowerCase()),
  );
  return Object.fromEntries(
    Object.entries(parameters).filter(([name]) =>
      formals.has(name.toLowerCase()),
    ),
  );
}

/**
 * Whether the master a Library part stores is the generated body it is
 * placed with, which leaves the part unbound (#1928): its own target, or
 * either body of the ideal comparator. An older comparator's `comparator`
 * names no body.
 */
export function namesOwnBody(symbolId: string, name: string): boolean {
  const descriptor = subcircuitDescriptor(symbolId);
  if (!descriptor) return false;
  const folded = name.toLowerCase();
  return (
    folded === placedSubcircuitTarget(descriptor.target).toLowerCase() ||
    callsIdealComparatorBody(descriptor, folded)
  );
}

/** What a refusal calls a part a Cell may implement: gate, op-amp, … */
function partKind(symbolId: string): string {
  return CELL_FLIP_FLOPS.has(symbolId)
    ? "flip-flop"
    : symbolId === "delay-cell"
      ? "Delay Cell"
      : isLibraryLogicGate(symbolId)
        ? "gate"
        : symbolId === "chopper"
          ? "chopper"
          : generatedBodyDevice(symbolId)?.deviceClass === "switch"
            ? "SPDT"
            : (amplifierKind(symbolId) ?? "part");
}

/**
 * A terminal of a part that a binding meets: one of its pins, its VDD or VSS
 * terminal, or the clock a chopper's label names.
 */
export interface PartTerminal {
  readonly pinName: string;
  readonly supply?: "VDD" | "VSS";
  readonly clock?: true;
  /** A pin the part may leave unwired, as a fully differential op-amp's VOCM. */
  readonly optional?: true;
}

/** One Pin of the Cell a gate calls, and the gate terminal on it. */
export interface GateCellPin extends PartTerminal {
  /** The Cell's Pin, as its `.subckt` line spells it. */
  readonly portName: string;
  /**
   * The part's pin (A, Y; D, CK, Q; IN+, OUT), its VDD or VSS terminal, or a
   * chopper's CK.
   */
  readonly pinName: string;
}

export type GateCellPinMatch = {
  /** The Cell's Pins that meet a gate terminal, in the Cell's order. */
  readonly pins: readonly GateCellPin[];
} & (
  | { readonly ok: true }
  | {
      readonly ok: false;
      /** The gate's pins the Cell has no Pin for. */
      readonly missing: readonly string[];
      /** The Cell's Pins that are no terminal of the gate. */
      readonly extra: readonly string[];
      readonly message: string;
    }
);

/**
 * A Library part's pins, then its VDD and VSS terminals. A chopper's or
 * SPDT's clock is no pin of it: the phase its label names reaches its body's
 * CK. A plain passive's are its two ends (#2847).
 */
export function libraryGateTerminals(
  symbolId: string,
): readonly PartTerminal[] {
  const subcircuit = subcircuitDescriptor(symbolId);
  if (subcircuit)
    return subcircuit.ports.map((port) =>
      port.supply
        ? { pinName: port.supply, supply: port.supply }
        : {
            pinName: port.pinName,
            ...(port.optional ? { optional: true as const } : {}),
          },
    );
  if (bindsExternalAsPassive(symbolId))
    return deviceDescriptor(symbolId)!.pinOrder.map((pinName) => ({
      pinName,
    }));
  const device = generatedBodyDevice(symbolId);
  if (!device) return [];
  return [
    ...device.pinOrder.map((pinName) => ({ pinName })),
    ...(callsClockedSwitchBody(drawnSwitchControl(device))
      ? [{ pinName: "CK", clock: true as const }]
      : []),
  ];
}

/** Whether a terminal is one of a part's own pins: not a supply or a clock. */
const isPartPin = (terminal: PartTerminal) =>
  !terminal.supply && !terminal.clock;

const spokenList = (names: readonly string[]) =>
  names.length < 2
    ? names.join("")
    : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

/** A Library part's own signal pins as a refusal spells them: IN+, IN- and OUT. */
export function spokenGatePins(symbolId: string): string {
  return spokenList(
    libraryGateTerminals(symbolId)
      .filter(isPartPin)
      .map((terminal) => terminal.pinName),
  );
}

/**
 * How a Library gate meets the Pins of a Cell that implements it: each of its
 * pins the Pin of that name, and its VDD and VSS terminals the Pins of theirs
 * where the Cell has them, since a Cell may take its supplies globally
 * instead. Names compare as SPICE compares them, without case. Undefined for
 * a symbol no Cell may implement.
 */
export function matchGateCellPins(
  symbolId: string,
  cell: { readonly name: string; readonly portNames: readonly string[] },
): GateCellPinMatch | undefined {
  return matchPartPins(symbolId, cell, { title: "Cell", noun: "Cell" });
}

/**
 * How a Library part meets the ports of an external definition that
 * implements it (#1928). A positional passive call can already carry its
 * artwork's pin names, including after its source files are removed.
 */
export function matchGateExternalPins(
  symbolId: string,
  definition: Pick<
    ExternalSubcircuitDefinition,
    "name" | "terminals" | "interfaceStatus"
  >,
): GateCellPinMatch | undefined {
  const portNames = definition.terminals.map((terminal) => terminal.name);
  const terminals = libraryGateTerminals(symbolId);
  if (!terminals.length) return undefined;
  if (
    definition.interfaceStatus === "declared" ||
    (bindsExternalAsPassive(symbolId) &&
      portNames.length === terminals.length &&
      terminals.every(({ pinName }) => portNames.includes(pinName)))
  )
    return matchPartPins(
      symbolId,
      { name: definition.name, portNames },
      { title: "External subcircuit", noun: "subcircuit" },
    );
  return {
    ok: false,
    pins: [],
    missing: terminals.filter(isPartPin).map((terminal) => terminal.pinName),
    extra: portNames,
    message: `External subcircuit ${definition.name} names its ports only by position; name them ${spokenGatePins(symbolId)} to bind the ${symbolId} to it`,
  };
}

interface ExternalCallTerminal extends ReviewedExternalTerminalBinding {
  readonly clock?: true;
  /** A bus terminal's members, in call order; each is one node (#2728). */
  readonly members?: readonly { readonly id: string; readonly name: string }[];
}

export interface ExternalTerminalBindings {
  readonly source: "component" | "reviewed" | "library" | "definition";
  readonly terminals: readonly ExternalCallTerminal[];
  /** Drawable Library pins can exist even when the body uses a global rail. */
  readonly pinNames: readonly string[];
  readonly reviewed?: ReviewedExternalDeviceBinding;
  readonly gate?: GateCellPinMatch;
  /** A stored passive may already use the definition's pins. New assignments must fit the artwork. */
  readonly passivePinMismatch?: Extract<GateCellPinMatch, { ok: false }>;
}

/** The ordered actual call interface for an external definition on this artwork. */
export function resolveExternalTerminalBindings(
  definition: ExternalSubcircuitDefinition,
  symbolId: string,
  component?: ComponentDefinition,
  variantId?: string,
): ExternalTerminalBindings {
  if (component?.circuitBinding) {
    const terminals = circuitComponentTerminals(
      component,
      definition,
      variantId,
    );
    return {
      source: "component",
      terminals,
      pinNames: terminals.map(({ pinName }) => pinName),
    };
  }
  const reviewed = reviewedExternalDefinitionBinding(definition, symbolId);
  if (reviewed)
    return {
      source: "reviewed",
      reviewed,
      terminals: reviewed.terminals,
      pinNames: reviewed.terminals.map(({ pinName }) => pinName),
    };
  const match = matchGateExternalPins(symbolId, definition);
  const passivePinMismatch =
    match?.ok === false && bindsExternalAsPassive(symbolId) ? match : undefined;
  // An older call can be wired directly to the definition's terminals.
  // A matching positional call also retains their order, even when reversed.
  const gate =
    passivePinMismatch ||
    (match?.ok && definition.interfaceStatus !== "declared")
      ? undefined
      : match;
  const byPortName = new Map(gate?.pins.map((pin) => [pin.portName, pin]));
  const libraryPins =
    gate && libraryGateTerminals(symbolId).map(({ pinName }) => pinName);
  const terminals = definition.terminals.map<ExternalCallTerminal>(
    ({ name, signal }) => {
      const pin = byPortName.get(name);
      return {
        targetName: name,
        pinName: pin?.pinName ?? name,
        interaction:
          pin?.supply && !libraryPins?.includes(pin.pinName)
            ? "property"
            : "canvas",
        ...(pin?.supply ? { supply: pin.supply } : {}),
        ...(pin?.clock ? { clock: true as const } : {}),
        ...(signal ? { members: signal.members } : {}),
      };
    },
  );
  const pinNames = libraryPins ?? terminals.map(({ pinName }) => pinName);
  // A substrate the part draws no pin for is its VSS terminal (#2855).
  for (const pin of gate?.pins ?? [])
    if (pin.supply && !pinNames.includes(pin.pinName))
      pinNames.push(pin.pinName);
  return {
    source: gate ? "library" : "definition",
    terminals,
    pinNames,
    ...(gate ? { gate } : {}),
    ...(passivePinMismatch ? { passivePinMismatch } : {}),
  };
}

/**
 * The names a passive's or winding's substrate port takes (#2855): SUB,
 * BULK and the like, or the number after its own ends, as GF180's
 * `ppolyf_u 1 2 3`. Undefined for any other part.
 */
function substratePortNames(
  symbolId: string,
  partPins: readonly string[],
): { names: ReadonlySet<string>; spoken: string } | undefined {
  if (!isPassiveOrWinding(symbolId)) return undefined;
  const numbers = partPins.map(Number).filter(Number.isInteger);
  const next = numbers.length ? String(Math.max(...numbers) + 1) : undefined;
  const names = ["SUB", "VSUB", "SUBSTRATE", "BULK", "BN"];
  return {
    names: new Set([...names, ...(next ? [next] : [])].map(foldNetName)),
    spoken: `${names.join(", ")}${next ? ` or ${next}` : ""}`,
  };
}

function matchPartPins(
  symbolId: string,
  cell: { readonly name: string; readonly portNames: readonly string[] },
  { title, noun }: { readonly title: string; readonly noun: string },
): GateCellPinMatch | undefined {
  const terminals = libraryGateTerminals(symbolId);
  if (!terminals.length) return undefined;
  const byName = new Map(
    terminals.map((terminal) => [foldNetName(terminal.pinName), terminal]),
  );
  const partPins = terminals.map((terminal) => terminal.pinName);
  const usual = cellPinsByUsualName(cell.portNames, partPins);
  const substrate = substratePortNames(symbolId, partPins);
  const pins: GateCellPin[] = [];
  const extra: string[] = [];
  for (const portName of cell.portNames) {
    const folded = foldNetName(portName);
    const usualPin = usual.byName.get(folded);
    const terminal =
      byName.get(folded) ??
      (usualPin === undefined ? undefined : byName.get(foldNetName(usualPin)));
    if (terminal) pins.push({ portName, ...terminal });
    // A PDK passive's or winding's substrate (#2855) is a terminal its symbol
    // draws no pin for: it takes the VSS Net chosen in Properties, else the
    // Cell's ground, as a block's VSS does.
    else if (
      substrate?.names.has(folded) &&
      !pins.some((pin) => pin.supply === "VSS")
    )
      pins.push({ portName, pinName: "VSS", supply: "VSS" });
    else extra.push(portName);
  }
  const signals = terminals.filter(isPartPin);
  const missing = signals
    .filter((terminal) => !terminal.optional)
    .filter((terminal) => !pins.some((pin) => pin.pinName === terminal.pinName))
    .map((terminal) => terminal.pinName);
  if (usual.ambiguous) {
    const { set, portNames } = usual.ambiguous;
    return {
      ok: false,
      pins,
      missing,
      extra,
      message: `${title} ${cell.name} does not fit the ${symbolId}: its Pins ${spokenList(
        portNames,
      )} could each be its ${set.pins.join(" or ")}. Rename ${set.rename}`,
    };
  }
  if (!missing.length && !extra.length) return { ok: true, pins };
  const plural = (names: readonly string[], one: string, many: string) =>
    names.length > 1 ? many : one;
  const problems = [
    ...(missing.length
      ? [`it has no ${plural(missing, "Pin", "Pins")} ${spokenList(missing)}`]
      : []),
    ...(extra.length
      ? [
          `its ${plural(extra, "Pin", "Pins")} ${spokenList(extra)} ${plural(
            extra,
            "is not one",
            "are not",
          )} of the ${partKind(symbolId)}'s`,
        ]
      : []),
  ];
  // The terminals it may leave out, as the part has them.
  const optional = [
    ...(terminals.some((terminal) => terminal.supply)
      ? [`VDD and VSS unless the ${noun} takes its supplies globally`]
      : []),
    ...(substrate ? [`a substrate ${substrate.spoken} where it has one`] : []),
    ...(terminals.some((terminal) => terminal.clock)
      ? [
          `CK for the clock its label names unless the ${noun} takes its clock globally`,
        ]
      : []),
    ...terminals
      .filter((terminal) => terminal.optional)
      .map((terminal) => `${terminal.pinName} where the ${noun} has one`),
  ];
  const sets = partPinNameSets(partPins);
  const usualNames = sets.length
    ? ` (or ${sets.map((set) => set.spoken).join(", and ")})`
    : "";
  return {
    ok: false,
    pins,
    missing,
    extra,
    message: `${title} ${cell.name} does not fit the ${symbolId}: ${problems.join(", and ")}. Its Pins must be ${spokenList(
      signals
        .filter((terminal) => !terminal.optional)
        .map((terminal) => terminal.pinName),
    )}, in any letter case${usualNames}${optional.map((clause) => `, and ${clause}`).join("")}`,
  };
}

/**
 * The Cell a Library gate or op-amp is bound to, and how it meets its Pins.
 * Undefined for any other Instance, or a Cell that is gone.
 */
export function gateCellBinding(
  project: Pick<CircuitProject, "documents">,
  instance: ParameterOwner,
): { cell: SchematicDocument; match: GateCellPinMatch } | undefined {
  const binding = instance.netlist?.binding;
  if (binding?.kind !== "subcircuit" || !bindsProjectCell(instance.symbolId))
    return undefined;
  const cell = project.documents.find(
    (document) => document.id === binding.childDocumentId,
  );
  if (!cell?.netlist) return undefined;
  const match = matchGateCellPins(instance.symbolId, {
    name: cell.netlist.name,
    portNames: projectCellInterface(cell.netlist).ports.map(
      (port) => port.name,
    ),
  });
  return match && { cell, match };
}

/**
 * The external definition a Library part is bound to (#1928), and how it
 * meets the definition's ports. Undefined for a reviewed standard cell or PDK
 * device, which its reviewed terminal order maps, for a definition that is
 * gone, and for any other Instance.
 */
export function gateExternalBinding(
  project: Pick<CircuitProject, "externalSubcircuitDefinitions"> &
    Partial<Pick<CircuitProject, "componentDefinitions">>,
  instance: ParameterOwner,
):
  | { definition: ExternalSubcircuitDefinition; match: GateCellPinMatch }
  | undefined {
  const binding = instance.netlist?.binding;
  if (
    binding?.kind !== "external-subcircuit" ||
    !bindsExternalByPartPins(project, instance.symbolId)
  )
    return undefined;
  const definition = project.externalSubcircuitDefinitions.find(
    (candidate) => candidate.id === binding.definitionId,
  );
  if (!definition) return undefined;
  const { gate: match } = resolveExternalTerminalBindings(
    definition,
    instance.symbolId,
  );
  return match && { definition, match };
}

/**
 * The Cell or external definition a Library part is bound to, by its name,
 * and how it meets its Pins (#1450, #1928).
 */
export function libraryPartBinding(
  project: Pick<CircuitProject, "documents" | "externalSubcircuitDefinitions"> &
    Partial<Pick<CircuitProject, "componentDefinitions">>,
  instance: ParameterOwner,
): { name: string; match: GateCellPinMatch } | undefined {
  const cell = gateCellBinding(project, instance);
  if (cell) return { name: cell.cell.netlist!.name, match: cell.match };
  const external = gateExternalBinding(project, instance);
  return external && { name: external.definition.name, match: external.match };
}
