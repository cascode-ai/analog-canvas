import {
  isPowerMarkerSymbol,
  type CircuitProject,
  type SchematicDocument,
} from "@icm/model";
import { deviceDescriptor, reviewedExternalBindingById } from "@icm/devices";
import type { DesignNetlistInstance, DesignNetlistNode } from "@icm/netlist";
import type { EdaSourceDiagnosticCode } from "./eda-source.js";
import { EDA_SOURCE_DEVICE_CLASSES } from "./eda-source-format.js";

export type EdaSourceReport = (
  code: EdaSourceDiagnosticCode,
  objectIds: string[],
  message: string,
) => void;

type SourceClass = (typeof EDA_SOURCE_DEVICE_CLASSES)[number];
const isSourceClass = (value: string | undefined): value is SourceClass =>
  (EDA_SOURCE_DEVICE_CLASSES as readonly string[]).includes(value ?? "");

/** A Cell Pin, Ground or supply marker: drawn as a port, not a device. */
export const isMarkerSymbol = (symbolId: string) =>
  symbolId === "port" ||
  symbolId === "port-filled" ||
  isPowerMarkerSymbol(symbolId);

/** The class terminal each Canvas pin becomes, or null for another set. */
function classPinMap(
  deviceClass: WrittenAs["deviceClass"],
  pins: readonly string[],
): Record<string, string> | null {
  // A call keeps its subcircuit's own terminal names.
  if (deviceClass === "subcircuit")
    return Object.fromEntries(pins.map((pin) => [pin, pin]));
  const roles =
    deviceClass === "mos" ? pins.map((pin) => pin.toUpperCase()) : pins;
  const sorted = [...roles].sort();
  const same = (expected: readonly string[]) =>
    JSON.stringify(sorted) === JSON.stringify([...expected].sort());
  if (deviceClass === "mos")
    return same(["D", "G", "S", "B"])
      ? Object.fromEntries(pins.map((pin) => [pin, pin.toUpperCase()]))
      : null;
  if (deviceClass === "voltage-source" || deviceClass === "current-source")
    return same(["+", "-"]) ? { "+": "P", "-": "N" } : null;
  for (const [positive, negative] of [
    ["1", "2"],
    ["P1", "P2"],
    ["+", "-"],
  ] as const)
    if (same([positive, negative])) return { [positive]: "P", [negative]: "N" };
  return null;
}

/** What an instance is written as: a device class, or a call and what it calls. */
type WrittenAs =
  | { deviceClass: SourceClass }
  | {
      deviceClass: "subcircuit";
      // Its terminals are the call's nodes, in their order.
      calls:
        | { kind: "external"; name: string; definitionId: string }
        | { kind: "cell"; name: string; documentId: string };
    };

/** The class an instance is written as, from Canvas's own device knowledge. */
export function writtenAs(
  project: CircuitProject,
  source: SchematicDocument["instances"][number],
  instance: DesignNetlistInstance,
): WrittenAs | null {
  if (isSourceClass(instance.deviceClass))
    return { deviceClass: instance.deviceClass };
  if (instance.deviceClass !== "hierarchical" || !instance.target) return null;
  // A reviewed PDK device keeps its class; a reviewed standard cell is a call.
  const reviewed = reviewedExternalBindingById(
    instance.reviewedExternalBindingId,
  );
  if (reviewed && isSourceClass(reviewed.deviceClass))
    return { deviceClass: reviewed.deviceClass };
  const binding = source.netlist?.binding;
  if (binding?.kind === "subcircuit")
    return {
      deviceClass: "subcircuit",
      calls: {
        kind: "cell",
        name: instance.target,
        documentId: binding.childDocumentId,
      },
    };
  const definition =
    binding?.kind === "external-subcircuit"
      ? project.externalSubcircuitDefinitions.find(
          (item) => item.id === binding.definitionId,
        )
      : undefined;
  if (!definition) return null;
  // A declared-only model drawn as a device keeps the device's class.
  const drawn = deviceDescriptor(source.symbolId, project)?.deviceClass;
  if (!definition.implementation && isSourceClass(drawn))
    return { deviceClass: drawn };
  return {
    deviceClass: "subcircuit",
    calls: {
      kind: "external",
      name: instance.target,
      definitionId: definition.id,
    },
  };
}

/** Device electrical conventions shared by both interchange versions. */
export function describeEdaSourceDevice(
  project: CircuitProject,
  source: SchematicDocument["instances"][number],
  instance: DesignNetlistInstance,
  deviceClass: WrittenAs["deviceClass"],
  nodes: readonly DesignNetlistNode[],
  block: EdaSourceReport,
) {
  const name = source.reference ?? instance.reference;
  const kind =
    deviceClass === "mos"
      ? deviceDescriptor(source.symbolId, project)?.mosBulkClass
      : undefined;
  if (deviceClass === "mos" && !kind) {
    block(
      "EDA_SOURCE_UNSUPPORTED_DEVICE",
      [instance.id],
      `${name}'s Symbol ${source.symbolId} has no known polarity`,
    );
    return null;
  }
  const pinMap = classPinMap(
    deviceClass,
    nodes.map((node) => node.pinName),
  );
  if (!pinMap) {
    block(
      "EDA_SOURCE_UNSUPPORTED_TERMINALS",
      [instance.id],
      `${name} has pins ${instance.nodes.map((node) => node.pinName).join("/")}, not a ${deviceClass}'s`,
    );
    return null;
  }
  // The scalar export validates with the design netlist's dimensions, then
  // leaves the entered overrides for the target EDA model.
  const defaults =
    deviceClass === "mos" ? source.netlist?.placementDefaults : undefined;
  const parameters = Object.fromEntries(
    instance.parameters.flatMap(({ name, rawValue }) =>
      defaults?.some((key) => key === name.toLowerCase())
        ? []
        : [[name, rawValue]],
    ),
  );
  if (
    (deviceClass === "voltage-source" || deviceClass === "current-source") &&
    parameters.waveform &&
    parameters.waveform !== "dc"
  ) {
    block(
      "EDA_SOURCE_UNSUPPORTED_WAVEFORM",
      [instance.id],
      `${name} is a ${parameters.waveform} source, not DC`,
    );
    return null;
  }
  // A reviewed PDK binding takes plain micrometre lengths.
  const micrometres = reviewedExternalBindingById(
    instance.reviewedExternalBindingId,
  )?.parameters.some(
    (item) =>
      (item.name === "w" || item.name === "l") &&
      item.targetUnit === "micrometre",
  );
  return {
    kind,
    pinMap,
    parameters,
    sourceLengthUnit: micrometres ? ("um" as const) : ("m" as const),
  };
}
