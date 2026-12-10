import {
  deriveStableId,
  hierarchicalSymbolId,
  type CircuitProject,
  type Net,
  type SchematicDocument,
} from "@icm/model";
import {
  configuredMosBulkNet,
  conventionalSupplyNet,
  drawsSupply,
  generatedMosSupplyName,
  mosBulkKind,
  readMosBulkConnections,
  resolveCommittedDocumentLogicalNets,
  type PlacedMosBodies,
  type PlacedMosBody,
} from "@icm/derived";
import {
  builtInModelContract,
  libraryPartBinding,
  IDEAL_COMPARATOR_TARGET,
  idealComparatorReadsSupply,
  isIdealComparatorBody,
  instanceBuiltInSubcircuit,
  isIdealOpampBody,
  isOptionalPortBehavioralBody,
  isLibraryPart,
  reviewedExternalDefinitionBinding,
} from "@icm/devices";
import type { DesignNetlistAnalysisOptions } from "./extract.js";
import {
  builtInBlockCallTarget,
  idealAnalogBlockCell,
} from "./ideal-analog-block-models.js";
import type { NetlistFormat } from "./net-name-codec.js";
import { pinsGround } from "./extract-ground-pin.js";

/**
 * The supplies a built-in body reads. The ideal amplifiers and the adder in
 * either format, and the multiplier and the numeric ideal comparator in
 * SPICE, read neither: that comparator's call has no supply nodes at all,
 * yet a flash ADC drawn with ground and no VDD gained a VDD Cell Pin that
 * nothing inside used. The ideal comparator whose high level is its own VDD
 * reads that supply alone. The ideal op-amp reads its supplies only once a
 * drawn or selected VDD powers it (ideal-opamp.ts), so an undrawn supply
 * takes no default. The passive parts and the generic blocks have no supply
 * ports. Every other body reads both.
 */
export function bodySupplies(
  target: string,
  format: NetlistFormat,
): readonly ("VDD" | "VSS")[] {
  if (
    isIdealComparatorBody(target) &&
    (target !== IDEAL_COMPARATOR_TARGET || format === "spice")
  )
    return idealComparatorReadsSupply(target) ? ["VDD"] : [];
  if (isIdealOpampBody(target) || isOptionalPortBehavioralBody(target))
    return [];
  const family = builtInModelContract(target)?.family;
  if (family === "passive" || family === "generic" || family === "amplifier")
    return [];
  return idealAnalogBlockCell(target, format) !== null ||
    (format === "spice" &&
      (target === "multiplier" || target === IDEAL_COMPARATOR_TARGET))
    ? []
    : ["VDD", "VSS"];
}

/**
 * The hidden VDD/VSS terminals of Analog Blocks whose body reads them, in a
 * Cell that neither binds them nor draws any supply of that domain, each
 * with the supplies its body reads. They take the default an unconnected MOS
 * body takes. A Cell that drew several supplies of a domain is asked to
 * choose instead.
 */
function blockSuppliesToDefault(
  source: CircuitProject,
  options: DesignNetlistAnalysisOptions,
): {
  documentId: string;
  instanceId: string;
  supply: "VDD" | "VSS";
  reads: readonly ("VDD" | "VSS")[];
}[] {
  return source.documents.flatMap((document) => {
    let logical:
      ReturnType<typeof resolveCommittedDocumentLogicalNets> | undefined;
    const drawn = new Map<"vdd" | "ground", boolean>();
    const domainDrawn = (domain: "vdd" | "ground") => {
      logical ??= resolveCommittedDocumentLogicalNets(document);
      if (!drawn.has(domain))
        drawn.set(domain, drawsSupply(document, domain, logical));
      return drawn.get(domain)!;
    };
    return document.instances.flatMap((instance) => {
      const descriptor = instanceBuiltInSubcircuit(source, instance);
      if (!descriptor) return [];
      // A User Component's own subcircuit may read both supplies.
      const reads = isLibraryPart(source, instance.symbolId)
        ? bodySupplies(
            builtInBlockCallTarget(instance, descriptor),
            options.format ?? "spice",
          )
        : (["VDD", "VSS"] as const);
      return descriptor.ports.flatMap((port) => {
        const supply = port.supply;
        if (!supply || !reads.includes(supply)) return [];
        const bound = document.nets.some((net) =>
          net.terminals.some(
            (pin) => pin.instanceId === instance.id && pin.pinName === supply,
          ),
        );
        if (bound || domainDrawn(supply === "VDD" ? "vdd" : "ground"))
          return [];
        return [
          { documentId: document.id, instanceId: instance.id, supply, reads },
        ];
      });
    });
  });
}

/**
 * The Net {@link withImplicitMosSupplies} adds to a Cell for a conventional
 * supply it had to supply itself, VDD or ground (`0`). Extraction reads it
 * back to say which bodies took that supply and which pin it became.
 */
export function implicitSupplyNetId(
  documentId: string,
  supply: "VDD" | "0",
): string {
  return deriveStableId("netlist-default-supply", documentId, supply);
}

export interface ImplicitMosSupplyProjection {
  project: CircuitProject;
  /**
   * The MOS bodies with no Net that the projection placed, by Document ID:
   * a placed body is a member of its Net in `project` and reads as wired
   * there, so whoever reports on bodies asks here how it came to be.
   */
  placedBodies: ReadonlyMap<string, PlacedMosBodies>;
}

/**
 * The rails of a gate bound to a standard cell, or to the VDD/VSS Pins of a
 * Cell or external definition (#1928).
 */
function boundGateRails(
  source: CircuitProject,
  instance: CircuitProject["documents"][number]["instances"][number],
): readonly { pinName: string; supply: "VDD" | "VSS" }[] {
  const binding = instance.netlist?.binding;
  const bound = libraryPartBinding(source, instance);
  const rail = (supply: "VDD" | "VSS") => ({ pinName: supply, supply });
  if (bound)
    return bound.match.pins.flatMap((pin) =>
      pin.supply ? [rail(pin.supply)] : [],
    );
  // A Cell Pin its custom artwork maps to a supply is that Cell's rail,
  // named as the Pin (#2842).
  if (binding?.kind === "subcircuit") {
    const child = source.documents.find(
      (document) => document.id === binding.childDocumentId,
    );
    const cellName = child?.netlist?.name;
    if (!cellName || instance.symbolId !== hierarchicalSymbolId(cellName))
      return [];
    return (child.presentation.cellSymbol?.artwork?.terminals ?? []).flatMap(
      (mapping) => {
        if (!("supply" in mapping)) return [];
        const pinName = child.netlist!.terminals.find(
          (terminal) => terminal.id === mapping.terminalId,
        )?.name;
        return pinName ? [{ pinName, supply: mapping.supply }] : [];
      },
    );
  }
  if (binding?.kind !== "external-subcircuit") return [];
  const definition = source.externalSubcircuitDefinitions.find(
    (candidate) => candidate.id === binding.definitionId,
  );
  const reviewed = reviewedExternalDefinitionBinding(
    definition,
    instance.symbolId,
  );
  return (
    reviewed?.terminals.flatMap((terminal) =>
      terminal.supply ? [rail(terminal.supply)] : [],
    ) ?? []
  );
}

/**
 * The rails of a gate bound to a standard cell or to a Cell of the Project
 * (#1450), or of a Cell whose artwork maps a Pin to a supply (#2842), that no
 * Net was chosen for, in a Cell that drew no supply of that domain: each
 * joins the conventional supply, as an unbound gate's does. A drawn supply is
 * read at export, or asked for when several were drawn
 * (MISSING_BLOCK_SUPPLY).
 */
function boundGateSuppliesToDefault(source: CircuitProject): {
  documentId: string;
  instanceId: string;
  pinName: string;
  supply: "VDD" | "VSS";
}[] {
  return source.documents.flatMap((document) => {
    let logical:
      ReturnType<typeof resolveCommittedDocumentLogicalNets> | undefined;
    const domainDrawn = (supply: "VDD" | "VSS") =>
      drawsSupply(
        document,
        supply === "VDD" ? "vdd" : "ground",
        (logical ??= resolveCommittedDocumentLogicalNets(document)),
      );
    return document.instances.flatMap((instance) => {
      const rails = new Map(
        boundGateRails(source, instance).map((rail) => [rail.pinName, rail]),
      );
      return [...rails.values()].flatMap(({ pinName, supply }) =>
        document.nets.some((net) =>
          net.terminals.some(
            (pin) => pin.instanceId === instance.id && pin.pinName === pinName,
          ),
        ) || domainDrawn(supply)
          ? []
          : [
              {
                documentId: document.id,
                instanceId: instance.id,
                pinName,
                supply,
              },
            ],
      );
    });
  });
}

/** A read-only electrical projection for schematic MOS bodies with no authored
 * connection. Supply symbols are not required to express the default substrate.
 * Existing body wiring, Cell defaults and explicit NoConnect remain authoritative.
 */
export function withImplicitMosSupplies(
  source: CircuitProject,
  options: DesignNetlistAnalysisOptions,
): ImplicitMosSupplyProjection {
  const blockSupplies = blockSuppliesToDefault(source, options);
  const cellRails = boundGateSuppliesToDefault(source);
  const missing = source.documents.flatMap((document) => {
    if (!document.instances.some(mosBulkKind)) return [];
    const logical = resolveCommittedDocumentLogicalNets(document);
    const readBody = readMosBulkConnections(document, logical);
    return document.instances.flatMap((instance) =>
      readBody(instance)?.status === "unresolved"
        ? [{ documentId: document.id, instanceId: instance.id }]
        : [],
    );
  });
  const placedBodies = new Map<string, Map<string, PlacedMosBody>>();
  if (!missing.length && !blockSupplies.length && !cellRails.length)
    return { project: source, placedBodies };
  const project = structuredClone(source);
  const addedVddPorts = new Set<string>();
  const supplies = new Map<string, { nmos?: Net; pmos?: Net }>();
  function supply(document: SchematicDocument, positive: boolean): Net {
    const kind = positive ? "pmos" : "nmos";
    const existing = conventionalSupplyNet(document, kind);
    if (existing) return existing;
    const name = generatedMosSupplyName(kind);
    const netId = implicitSupplyNetId(document.id, name);
    const ownerId = deriveStableId(
      "netlist-default-supply-owner",
      document.id,
      name,
    );
    const net: Net = {
      id: netId,
      terminals: [{ instanceId: ownerId, pinName: positive ? "P" : "0" }],
    };
    document.nets.push(net);
    document.instances.push({
      id: ownerId,
      symbolId: positive ? "vdd-port" : "ground",
      placement: null,
    });
    const formal =
      positive &&
      pinsGround(options.groundPin) &&
      !(options.rootAsTopLevel && document.id === options.rootDocumentId) &&
      document.netlist;
    if (formal) {
      formal.terminals.unshift({
        id: `${ownerId}-port`,
        name,
        netId,
        direction: "inout",
        interfaceInstanceIds: [ownerId],
      });
      addedVddPorts.add(document.id);
    } else {
      document.connectivityEvidence.push({
        id: `${ownerId}-claim`,
        kind: "name-claim",
        netId,
        name,
        scope: "global",
        powerDomain: positive ? "vdd" : "ground",
        owner: { kind: "power-marker", objectId: ownerId },
      });
    }
    return net;
  }
  /** The Cell's default supply of one domain, made once. */
  function defaultSupply(document: SchematicDocument, positive: boolean): Net {
    let result = supplies.get(document.id);
    if (!result) supplies.set(document.id, (result = {}));
    return positive
      ? (result.pmos ??= supply(document, true))
      : (result.nmos ??= supply(document, false));
  }
  function defaults(document: SchematicDocument) {
    return {
      pmos: defaultSupply(document, true),
      nmos: defaultSupply(document, false),
    };
  }
  for (const item of missing) {
    const document = project.documents.find((d) => d.id === item.documentId)!;
    const instance = document.instances.find((i) => i.id === item.instanceId)!;
    const kind = mosBulkKind(instance)!;
    const configured = configuredMosBulkNet(document, kind);
    const net = configured ?? defaults(document)[kind];
    // Only a stranded policy binding can make a physically present B
    // unresolved. Ordinary missing bodies have no membership to remove.
    if (instance.mosBulkBinding) {
      for (const candidate of document.nets)
        candidate.terminals = candidate.terminals.filter(
          (pin) => pin.instanceId !== instance.id || pin.pinName !== "B",
        );
    }
    net.terminals.push({ instanceId: instance.id, pinName: "B" });
    let placed = placedBodies.get(document.id);
    if (!placed) placedBodies.set(document.id, (placed = new Map()));
    placed.set(instance.id, configured ? "cell-default" : "conventional");
  }
  for (const item of blockSupplies) {
    const document = project.documents.find((d) => d.id === item.documentId)!;
    // The defaults of every supply the body reads are made together, as a
    // MOS body's are. A body that reads VDD alone, the comparator whose high
    // level is its own VDD, gives a Cell drawn without ground no VSS pin.
    for (const read of item.reads) defaultSupply(document, read === "VDD");
    defaultSupply(document, item.supply === "VDD").terminals.push({
      instanceId: item.instanceId,
      pinName: item.supply,
    });
  }
  for (const item of cellRails) {
    const document = project.documents.find((d) => d.id === item.documentId)!;
    defaultSupply(document, item.supply === "VDD").terminals.push({
      instanceId: item.instanceId,
      pinName: item.pinName,
    });
  }
  // A newly exposed supply belongs on both sides of an internal Cell call.
  // Ground propagation is handled by the existing VSS interface projection.
  // A caller takes the defaults its child took: one calling a child whose
  // only default is VDD, an ideal comparator's, gains no ground either.
  let changed = true;
  while (changed) {
    changed = false;
    for (const document of project.documents) {
      for (const instance of [...document.instances]) {
        const binding = instance.netlist?.binding;
        if (binding?.kind !== "subcircuit") continue;
        const child = supplies.get(binding.childDocumentId);
        if (!child) continue;
        const caller = supplies.get(document.id);
        if ((child.pmos && !caller?.pmos) || (child.nmos && !caller?.nmos)) {
          if (child.pmos) defaultSupply(document, true);
          if (child.nmos) defaultSupply(document, false);
          changed = true;
        }
        if (!addedVddPorts.has(binding.childDocumentId)) continue;
        if (
          document.nets.some((net) =>
            net.terminals.some(
              (pin) => pin.instanceId === instance.id && pin.pinName === "VDD",
            ),
          )
        )
          continue;
        defaultSupply(document, true).terminals.push({
          instanceId: instance.id,
          pinName: "VDD",
        });
        changed = true;
      }
    }
  }
  return { project, placedBodies };
}
