import {
  CURRENT_MODEL_SCHEMA_VERSION,
  CURRENT_SYMBOL_LIBRARY_LOCK,
  CircuitProjectSchema,
  deriveStableId,
} from "@icm/model";
import {
  type ReviewedExternalDeviceBinding,
  deviceDescriptor,
  convertMosJunctionOverrides,
  mosJunctionParameters,
  GPDK045_MOS_MODELS,
  ICS55_MOS_MODELS,
  capturedExternalParameter,
  reviewedExternalBindingForMaster,
  reviewedSizeModelled,
  reviewedExternalBindingForTerminalCount,
  sky130MicrometresToProjectLength,
  sky130FixedPoly,
  reviewedExternalBindingById,
} from "@icm/devices";
import {
  externalSubcircuitSymbolId,
  isPdkMappableSymbolId,
  isRazaviProductSymbolId,
  resolvePdkSymbolMapping,
} from "@icm/symbols";
import type { PdkSymbolMappingOverride } from "@icm/symbols";
import type {
  CircuitProject,
  ExternalSubcircuitDefinition,
  Instance,
  InstanceNetlistBinding,
  NetlistDeviceClass,
  Net,
  ProjectModelSource,
  SchematicDocument,
  SourceSpan,
} from "@icm/model";

import type { SpiceCompileResult } from "./compiler.js";
import type { SpiceCompileOptions } from "./dialect.js";
import { diagnostic } from "./diagnostics.js";
import type { SpiceDiagnostic } from "./diagnostics.js";
import type { CircuitCellIR, CircuitIR, CircuitInstanceIR } from "./ir.js";
import type { SourceBundle, SpiceSourceInput } from "./source-types.js";
import { SPICE_NONLINEAR_SOURCE, type SpiceStatement } from "./syntax.js";
import { compileSpiceSources } from "./compiler.js";
import {
  decodeSourceContent,
  isSpectreSource,
  normalizeSourcePath,
} from "./source.js";
import { modelGroupNames } from "./conversion.js";
import { canonicalSpiceNumber, parseSpiceNumber } from "./expression.js";
import { withFileParameters } from "./file-parameters.js";
import { importLimitDiagnostics } from "./import-limits.js";
import { parseNgspiceSourceParameters } from "./source-parameters.js";
import {
  untypedComponents,
  untypedFamily,
  untypedDeviceDiagnostic,
  untypedParameterSymbol,
  untypedSymbolId,
} from "./untyped-devices.js";

export interface SpiceImportResult extends SpiceCompileResult {
  project: CircuitProject | null;
}

/**
 * A body Analog Canvas writes itself that the sources define, such as an
 * op-amp's subcircuit or the ideal switch's model card: each card naming it
 * imports as the part that wrote it, and a subcircuit body as no Cell. The
 * netlist package tells such a body from an author's own of the same name
 * (`findBuiltInBodies`); the importer only reads what it found.
 */
export interface SpiceBuiltInBody {
  /** The verified declaration in the prepared source, not just its name. */
  readonly source: { readonly path: string; readonly line: number };
  /** The body's name, as the sources spell it. */
  readonly name: string;
  /**
   * What the name is: a subcircuit, which `X` calls name, or a model card,
   * which device cards such as `S` name.
   */
  readonly kind: "subcircuit" | "model";
  /** The part's Symbol. */
  readonly symbolId: string;
  /** The subcircuit the part is bound to, as a placed one is; a part that takes no binding, such as a switch, has none. */
  readonly target?: string;
  /**
   * The letters the part's reference starts with, where they are not X: a
   * card that writes an X before them, as SPICE writes a call and the
   * conversion from Spectre names one, keeps the reference without it.
   */
  readonly referencePrefix?: string;
  /** Parameters the body's name stands for, such as an adder's signs. */
  readonly parameters?: Readonly<Record<string, string>>;
  /**
   * The body's ports in the order it lists them: a Symbol pin; a supply the
   * part takes as a property; the Cell's ground, which a switch reads its
   * control against; or the clock its label names, as a chopper's. A supply
   * the body does not read is left unbound where a card passes ground,
   * which is what an unbound one exports as; bound, it could export as
   * another card.
   */
  readonly ports: readonly (
    | { readonly pinName: string }
    | { readonly supply: "VDD" | "VSS"; readonly unboundAtGround: boolean }
    | { readonly ground: true }
    | { readonly phase: true }
  )[];
}

export interface SpiceImportOptions {
  /** Input before frontend conversion; never used as mutable connectivity. */
  originalSources?: readonly SpiceSourceInput[];
  symbolMappings?: readonly PdkSymbolMappingOverride[];
  /** Drawing evidence applies to unresolved external calls, without retyping devices. */
  externalSymbolMappings?: readonly PdkSymbolMappingOverride[];
  namingProfile?: "native" | "cadence-bang";
  /** Bodies Analog Canvas writes itself among the sources' subcircuits. */
  builtInBodies?: readonly SpiceBuiltInBody[];
  /**
   * The device type (`nmos`, `pmos`, `npn`, `pnp`, `d`) of a model the
   * sources call but no model card declares, by its name in any case, as
   * another reading of the same files says it, such as the symbols an RNL
   * drawing draws its parts with. A card the sources declare decides.
   */
  modelTypes?: ReadonlyMap<string, string>;
  /**
   * Models the original sources declare in a form the conversion left out
   * (a foundry's native MOS card): declared, so a part naming one has its
   * model, though only `modelTypes` gives its type.
   */
  declaredModelNames?: readonly string[];
  /**
   * The name a call of an external master was written with, by its card's
   * file path and line, where the conversion put SPICE's X before it
   * (`C1 (a b) cfmom_2t` printed as `XC1`): its Reference, as Spectre
   * names it.
   */
  callReferences?: ReadonlyMap<string, string>;
  /**
   * How a refused device whose model no card declares is told to recover:
   * by adding a card (the default), or, for a caller that takes device types
   * itself (an Agent's delivery), by giving its type in `modelTypes`.
   */
  undeclaredModels?: "add-card" | "give-type";
  /**
   * Library blocks the sources call but do not define, as Analog Canvas
   * writes a block whose body a simulator's libraries give (`callOnlyBlock`
   * of @icm/netlist), by the name its calls give, as another reading of the
   * same files says it, such as the RNL symbol its calls are drawn with.
   * Each call of one imports as that block; a definition the sources give
   * decides.
   */
  calledBlocks?: readonly ImportedBody[];
  /**
   * Subcircuits the sources define that are a library's, not the circuit's,
   * by name, as another reading of the same files says it, such as the
   * levels an RNL drawing leaves undrawn. None becomes a Cell, and nothing
   * in one needs a symbol: each call of one is a call of an external
   * subcircuit, its pins the body's ports, and the bodies stay the text they
   * are, with the file level's parameters, options, functions and model
   * cards, as a model source the Project keeps (`librarySource`). A built-in
   * body is the part that wrote it still; only a SPICE source is read so.
   */
  libraryBodies?: readonly string[];
}

/** What a built-in body imports as, wherever the sources have it. */
type ImportedBody = Omit<SpiceBuiltInBody, "source">;

/**
 * The key a built-in body is found by: its kind and its name, any case; a
 * called block's is `call`.
 */
const builtInBodyKey = (
  kind: SpiceBuiltInBody["kind"] | "call",
  name: string,
) => `${kind}:${name.toLowerCase()}`;

/** The built-in body a card names, if the sources define one or call it as a called block. */
function calledBuiltInBody(
  instance: CircuitInstanceIR,
  bodies: ReadonlyMap<string, ImportedBody>,
): ImportedBody | undefined {
  if (instance.target.kind === "subcircuit")
    return bodies.get(builtInBodyKey("subcircuit", instance.target.cellName));
  if (instance.target.kind === "model")
    return bodies.get(builtInBodyKey("model", instance.target.modelName));
  if (instance.target.kind === "external-subcircuit")
    return bodies.get(builtInBodyKey("call", instance.target.masterName));
  return undefined;
}

/**
 * The pin a card's node meets on the part a built-in body imports as: a
 * Symbol pin, a supply, or null where the part takes the node otherwise (a
 * supply left unbound, the ground a switch reads, the clock its label names).
 */
function builtInBodyPin(
  body: ImportedBody,
  position: number,
  atGround: boolean,
): string | null {
  const port = body.ports[position];
  if (!port) return null;
  if ("pinName" in port) return port.pinName;
  if ("supply" in port)
    return atGround && port.unboundAtGround ? null : port.supply;
  return null;
}

/** The part's reference: the card's name, without an X SPICE put before it. */
function builtInReference(name: string, prefix: string | undefined): string {
  return prefix &&
    /^x/iu.test(name) &&
    name.slice(1).toUpperCase().startsWith(prefix.toUpperCase())
    ? name.slice(1)
    : name;
}

/** A card naming a built-in body, as the part that wrote it. */
function importBuiltInBlock(
  instance: CircuitInstanceIR,
  body: ImportedBody,
  diagnostics: SpiceDiagnostic[],
): Instance | null {
  if (instance.terminals.length !== body.ports.length) {
    diagnostics.push(
      diagnostic(
        "SPICE_IMPORT_UNSUPPORTED_SYMBOL",
        "error",
        "import",
        `${instance.name} calls ${body.name} with ${instance.terminals.length} nodes for its ${body.ports.length} ports`,
        instance.sourceRef,
      ),
    );
    return null;
  }
  return {
    id: instance.id,
    symbolId: body.symbolId,
    sourceRef: instance.sourceRef,
    importProvenance: {
      kind: "opaque",
      sourceMasterName: body.name,
      sourceTarget: `${body.kind}:${body.name}`,
      status: "resolved",
      terminalMapping: instance.terminals.flatMap((terminal) => {
        const port = body.ports[terminal.position];
        return port && "pinName" in port
          ? [{ sourcePosition: terminal.position, pinName: port.pinName }]
          : [];
      }),
    },
    placement: null,
    reference: builtInReference(instance.name, body.referencePrefix),
    netlist: {
      ...(body.target
        ? {
            binding: {
              kind: "unresolved-subcircuit" as const,
              name: body.target,
            },
          }
        : {}),
      parameters: {
        ...Object.fromEntries(
          Object.entries(instance.parameters).map(([name, parameter]) => [
            name,
            parameter.rawText,
          ]),
        ),
        ...body.parameters,
      },
    },
  };
}

function importedNetName(
  name: string,
  scope: "local" | "global",
  namingProfile: NonNullable<SpiceImportOptions["namingProfile"]>,
): { name: string; scope: "local" | "global"; sourceName: string } {
  if (
    namingProfile === "cadence-bang" &&
    name.length > 1 &&
    name.endsWith("!")
  ) {
    return { name: name.slice(0, -1), scope: "global", sourceName: name };
  }
  return { name, scope, sourceName: name };
}

interface ImportSymbolMapping {
  symbolId: string;
  pinNames?: readonly string[];
  registryId?: string;
  /** The reviewed master to bind when the source uses another name or card. */
  reviewedMaster?: string;
  /** A card of unknown type drawn with the Project's box of its family
   * (`untypedComponent`), whose class the registry does not hold. */
  untyped?: { letter: string; deviceClass: NetlistDeviceClass };
}

function explicitSymbolOverride(
  modelName: string,
  terminalCount: number,
  symbolMappings: readonly PdkSymbolMappingOverride[],
): ImportSymbolMapping | undefined {
  const override = symbolMappings.find(
    (candidate) =>
      candidate.modelName.toLowerCase() === modelName.toLowerCase() &&
      candidate.terminalCount === terminalCount &&
      candidate.pinNames.length === terminalCount &&
      isPdkMappableSymbolId(candidate.symbolId),
  );
  return override
    ? {
        symbolId: override.symbolId,
        ...(override.pinNames ? { pinNames: override.pinNames } : {}),
        ...(override.registryId ? { registryId: override.registryId } : {}),
      }
    : undefined;
}

function externalDefinitionId(masterName: string): string {
  return deriveStableId("external-subcircuit", masterName.toLowerCase());
}

function netlistDeviceClass(symbolId: string): NetlistDeviceClass | null {
  const classes: Readonly<Record<string, NetlistDeviceClass>> = {
    resistor: "resistor",
    capacitor: "capacitor",
    inductor: "inductor",
    "inductor-compact": "inductor",
    nmos: "mos",
    pmos: "mos",
    diode: "diode",
    "zener-diode": "diode",
    npn: "bjt",
    pnp: "bjt",
    njfet: "jfet",
    pjfet: "jfet",
    "voltage-source": "voltage-source",
    "current-source": "current-source",
    "voltage-controlled-switch": "switch",
    ground: "net-marker",
    vdd: "net-marker",
  };
  return classes[symbolId] ?? null;
}

/** A D card of two nodes is the diode its letter says, whatever its model. */
function isDiodeCard(instance: CircuitInstanceIR): boolean {
  return /^d/iu.test(instance.name) && instance.terminals.length === 2;
}

/** The Document an imported Cell becomes, by its name. */
export function importedDocumentId(cellName: string): string {
  return deriveStableId("document", cellName.toLowerCase());
}

function importedNetlistBinding(
  instance: CircuitInstanceIR,
  mapping: ImportSymbolMapping,
): InstanceNetlistBinding | undefined {
  if (instance.target.kind === "subcircuit") {
    return {
      kind: "unresolved-subcircuit",
      name: instance.target.cellName,
    };
  }
  if (instance.target.kind === "external-subcircuit") {
    return {
      kind: "external-subcircuit",
      definitionId: externalDefinitionId(
        mapping.reviewedMaster ?? instance.target.masterName,
      ),
    };
  }
  if (mapping.reviewedMaster) {
    return {
      kind: "external-subcircuit",
      definitionId: externalDefinitionId(mapping.reviewedMaster),
    };
  }
  const deviceClass =
    mapping.untyped?.deviceClass ?? netlistDeviceClass(mapping.symbolId);
  if (!deviceClass) return undefined;
  switch (instance.target.kind) {
    case "primitive":
      return { kind: "primitive", deviceClass };
    case "model":
      return { kind: "model", deviceClass, name: instance.target.modelName };
    case "opaque":
      return { kind: "model", deviceClass, name: instance.target.sourceName };
  }
}

function reviewedMapping(
  binding: ReviewedExternalDeviceBinding,
): ImportSymbolMapping {
  return {
    symbolId: binding.symbolId,
    pinNames: binding.terminals.map((t) => t.pinName),
    registryId: binding.id,
    reviewedMaster: binding.masterName,
  };
}

/** Only a single literal width in wrapper units can confirm a fixed-width call. */
function matchesWidth(
  parameters: CircuitInstanceIR["parameters"],
  expected: string,
): boolean {
  const widths = Object.values(parameters).filter(
    ({ normalizedName }) => normalizedName === "w",
  );
  if (widths.length !== 1) return false;
  const width = parseSpiceNumber(widths[0]!.rawText);
  if (!width || width.suffix || width.trailingUnit) return false;
  return canonicalSpiceNumber(width.raw) === canonicalSpiceNumber(expected);
}

function symbolFor(
  instance: CircuitInstanceIR,
  modelTypeByName: ReadonlyMap<string, string>,
  symbolMappings: readonly PdkSymbolMappingOverride[],
  localCells: ReadonlySet<string>,
): ImportSymbolMapping | null {
  if (instance.target.kind === "subcircuit") {
    return {
      symbolId: deriveStableId(
        "hierarchical-symbol",
        instance.target.cellName.toLowerCase(),
      ),
    };
  }
  if (instance.target.kind === "external-subcircuit") {
    const mapping = resolvePdkSymbolMapping(
      instance.target.masterName,
      instance.terminals.length,
      symbolMappings,
    );
    if (!mapping && !localCells.has(instance.target.masterName.toLowerCase())) {
      const poly = sky130FixedPoly(
        instance.target.masterName,
        instance.terminals.length,
      );
      if (
        poly &&
        !localCells.has(poly.binding.masterName.toLowerCase()) &&
        matchesWidth(instance.parameters, poly.width)
      ) {
        return reviewedMapping(poly.binding);
      }
    }
    return {
      symbolId:
        mapping?.symbolId ??
        externalSubcircuitSymbolId(
          externalDefinitionId(instance.target.masterName),
        ),
      ...(mapping?.pinNames ? { pinNames: mapping.pinNames } : {}),
      ...(mapping?.registryId ? { registryId: mapping.registryId } : {}),
    };
  }
  if (instance.target.kind === "model") {
    const pdkMapping = explicitSymbolOverride(
      instance.target.modelName,
      instance.terminals.length,
      symbolMappings,
    );
    if (pdkMapping) {
      return {
        symbolId: pdkMapping.symbolId,
        ...(pdkMapping.pinNames ? { pinNames: pdkMapping.pinNames } : {}),
        ...(pdkMapping.registryId ? { registryId: pdkMapping.registryId } : {}),
      };
    }
    // An S card naming a model of the author's own: a switch the voltage
    // across its two control nodes closes. Analog Canvas's own ideal switch
    // is a built-in body, read before this.
    if (/^s/iu.test(instance.name) && instance.terminals.length === 4)
      return {
        symbolId: "voltage-controlled-switch",
        pinNames: ["P", "N", "CP", "CN"],
      };
    const modelType = modelTypeByName.get(
      instance.target.modelName.toLowerCase(),
    );
    const native =
      modelType === undefined && isDiodeCard(instance)
        ? reviewedExternalBindingForTerminalCount(
            instance.target.modelName,
            instance.terminals.length,
            "external-model",
          )
        : undefined;
    if (native) return reviewedMapping(native);
    if (instance.terminals.length === 2 && modelType === "d")
      return { symbolId: "diode", pinNames: ["A", "K"] };
    if (instance.terminals.length === 3 && modelType === "npn")
      return { symbolId: "npn", pinNames: ["C", "B", "E"] };
    if (instance.terminals.length === 3 && modelType === "pnp")
      return { symbolId: "pnp", pinNames: ["C", "B", "E"] };
    if (instance.terminals.length === 3 && modelType === "njf")
      return { symbolId: "njfet", pinNames: ["D", "G", "S"] };
    if (instance.terminals.length === 3 && modelType === "pjf")
      return { symbolId: "pjfet", pinNames: ["D", "G", "S"] };
    if (instance.terminals.length === 4 && modelType === "nmos")
      return { symbolId: "nmos", pinNames: ["D", "G", "S", "B"] };
    if (instance.terminals.length === 4 && modelType === "pmos")
      return { symbolId: "pmos", pinNames: ["D", "G", "S", "B"] };
    // A reviewed SKY130 MOS written as a plain M card, as this product once
    // exported a MOS bound to the model by name, has no .model card. The
    // reviewed table says which transistor it is, and that it is a
    // subcircuit: it imports as the X call the SKY130 simulation profile
    // runs, not as a model card of that name (#1249). Its W and L are
    // already in metres.
    const reviewed =
      modelType === undefined && instance.terminals.length === 4
        ? reviewedExternalBindingForMaster(instance.target.modelName)
        : undefined;
    if (
      reviewed &&
      (["nmos", "pmos", "ndmos", "pdmos"] as const).some(
        (symbolId) => symbolId === reviewed.symbolId,
      )
    )
      return reviewedMapping(reviewed);
    // No type for its model: a D card is the diode SPICE says it is; an M,
    // Q or J card is a box of its family, which no name decides (#2294).
    if (modelType === undefined) {
      if (isDiodeCard(instance))
        return { symbolId: "diode", pinNames: ["A", "K"] };
      const untyped = untypedFamily(instance);
      if (untyped)
        return {
          symbolId: untypedSymbolId(untyped.letter, untyped.pins.length),
          pinNames: untyped.pins,
          untyped: {
            letter: untyped.letter,
            deviceClass: untyped.family.deviceClass,
          },
        };
    }
    return null;
  }
  if (instance.target.kind === "opaque") {
    const pdkMapping = explicitSymbolOverride(
      instance.target.sourceName,
      instance.terminals.length,
      symbolMappings,
    );
    return pdkMapping
      ? {
          symbolId: pdkMapping.symbolId,
          ...(pdkMapping.pinNames ? { pinNames: pdkMapping.pinNames } : {}),
          ...(pdkMapping.registryId
            ? { registryId: pdkMapping.registryId }
            : {}),
        }
      : null;
  }
  if (instance.target.kind !== "primitive") return null;
  const symbols: Record<string, ImportSymbolMapping> = {
    resistor: { symbolId: "resistor" },
    capacitor: { symbolId: "capacitor" },
    // Imported L elements take the scale-reconciled Inductor so an imported
    // schematic reads at the same scale as its R and C.
    inductor: { symbolId: "inductor-compact" },
    nmos: { symbolId: "nmos" },
    pmos: { symbolId: "pmos" },
    "voltage-source": { symbolId: "voltage-source" },
    "current-source": { symbolId: "current-source" },
    vcvs: { symbolId: "vcvs", pinNames: ["+", "-", "CTRL+", "CTRL-"] },
    vccs: { symbolId: "vccs", pinNames: ["+", "-", "CTRL+", "CTRL-"] },
    cccs: { symbolId: "cccs", pinNames: ["+", "-"] },
    ccvs: { symbolId: "ccvs", pinNames: ["+", "-"] },
  };
  const mapping = symbols[instance.target.family];
  return mapping && isRazaviProductSymbolId(mapping.symbolId) ? mapping : null;
}

function targetDescription(
  instance: CircuitInstanceIR,
  symbolMappings: readonly PdkSymbolMappingOverride[],
): string {
  switch (instance.target.kind) {
    case "primitive":
      return `primitive:${instance.target.family}`;
    case "model":
      return `model:${instance.target.modelName}`;
    case "subcircuit":
      return `subcircuit:${instance.target.cellName}`;
    case "external-subcircuit":
      return `external-subcircuit:${instance.target.masterName}`;
    case "opaque":
      return explicitSymbolOverride(
        instance.target.sourceName,
        instance.terminals.length,
        symbolMappings,
      )
        ? `model:${instance.target.sourceName}`
        : `opaque:${instance.target.sourceName}`;
  }
}

function importProvenance(
  instance: CircuitInstanceIR,
  modelTypeByName: ReadonlyMap<string, string>,
  declaredModels: ReadonlySet<string>,
  symbolMappings: readonly PdkSymbolMappingOverride[],
): NonNullable<Instance["importProvenance"]> {
  switch (instance.target.kind) {
    case "primitive":
      return {
        kind: "primitive",
        sourceMasterName: instance.target.family,
        sourceTarget: targetDescription(instance, symbolMappings),
        status: "resolved",
      };
    case "model": {
      // A D card's type is its letter's, whatever its model.
      const modelType =
        modelTypeByName.get(instance.target.modelName.toLowerCase()) ??
        (isDiodeCard(instance) ? "d" : undefined);
      // A type the caller gives draws the part; only a card is its model.
      return {
        kind: "model",
        sourceMasterName: instance.target.modelName,
        sourceTarget: targetDescription(instance, symbolMappings),
        status: declaredModels.has(instance.target.modelName.toLowerCase())
          ? "resolved"
          : "missing",
        ...(modelType ? { modelType } : {}),
      };
    }
    case "subcircuit":
      // The second importer pass resolves the stable child document id. Until
      // then the evidence records the target name without deriving it from a
      // mutable compatibility property.
      return {
        kind: "subcircuit",
        sourceMasterName: instance.target.cellName,
        sourceTarget: targetDescription(instance, symbolMappings),
        status: "missing",
      };
    case "external-subcircuit":
      return {
        kind: "opaque",
        sourceMasterName: instance.target.masterName,
        sourceTarget: targetDescription(instance, symbolMappings),
        status: "missing",
      };
    case "opaque":
      return {
        kind: "opaque",
        sourceMasterName: instance.target.sourceName,
        sourceTarget: targetDescription(instance, symbolMappings),
        status: "resolved",
      };
  }
}

/**
 * A device card naming a model no card declares, whose card fits no family
 * Analog Canvas draws (an M card of three nodes): say what is missing. It
 * never asks for a made-up card (#2294): the library that defines the model
 * is what is missing, or, for a caller that gives them, its device type.
 */
function undeclaredModelMessage(
  instance: CircuitInstanceIR,
  modelTypeByName: ReadonlyMap<string, string>,
  spectre: boolean,
  givesModelTypes: boolean,
): string | undefined {
  if (instance.target.kind !== "model") return undefined;
  const model = instance.target.modelName;
  if (modelTypeByName.has(model.toLowerCase())) return undefined;
  const declaration = spectre ? "model statement" : "card";
  return `${instance.name} uses model ${model}, which no ${declaration} declares, and its card of ${instance.terminals.length} nodes fits no device family. Include the library that defines ${model}${givesModelTypes ? ", or give its device type in modelTypes" : ""}.`;
}

/**
 * An independent source's card tail comes in as one value (`0.9 AC 1 0
 * PULSE(0.9 0.91 1u 1n 1n 1u 3u)`, kept whole in `dc`). A Canvas source keeps it apart: the DC value, the AC
 * magnitude and phase, and the transient function with its arguments, and its
 * value label shows the DC value, not the card. A tail that is only a DC
 * value, or that does not fit those fields (an EXP function, a PULSE with
 * defaulted arguments, a parameter reference), stays as written.
 */
function structureSourceTail(parameters: Record<string, string>): void {
  if (parameters.dc === undefined) return;
  const parsed = parseNgspiceSourceParameters(parameters.dc, {
    requireDc: false,
  });
  if (!parsed.ok) return;
  const fields = Object.keys(parsed.parameters).filter(
    (name) => name !== "dc" && name !== "waveform",
  );
  if (!fields.length && parsed.parameters.waveform === "dc") return;
  delete parameters.dc;
  // A DC-only waveform is the plain source: it names no waveform.
  const { waveform, ...rest } = parsed.parameters;
  Object.assign(parameters, rest, waveform === "dc" ? {} : { waveform });
}
function importInstance(
  instance: CircuitInstanceIR,
  diagnostics: SpiceDiagnostic[],
  modelTypeByName: ReadonlyMap<string, string>,
  declaredModels: ReadonlySet<string>,
  symbolMappings: readonly PdkSymbolMappingOverride[],
  builtInBodies: ReadonlyMap<string, ImportedBody>,
  spectre: boolean,
  givesModelTypes: boolean,
  localCells: ReadonlySet<string>,
): Instance | null {
  const body = calledBuiltInBody(instance, builtInBodies);
  if (body) return importBuiltInBlock(instance, body, diagnostics);
  const mapping = symbolFor(
    instance,
    modelTypeByName,
    symbolMappings,
    localCells,
  );
  if (!mapping) {
    diagnostics.push(
      diagnostic(
        "SPICE_IMPORT_UNSUPPORTED_SYMBOL",
        "error",
        "import",
        undeclaredModelMessage(
          instance,
          modelTypeByName,
          spectre,
          givesModelTypes,
        ) ??
          `Import cannot draw ${instance.name} (${instance.target.kind === "primitive" ? instance.target.family.replaceAll("-", " ") : targetDescription(instance, symbolMappings).replace(/^[^:]*:/u, "")}). Replace or remove it, then import again.`,
        instance.sourceRef,
      ),
    );
    return null;
  }
  const netlistBinding = importedNetlistBinding(instance, mapping);
  const reviewed =
    instance.target.kind === "external-subcircuit"
      ? reviewedExternalBindingForTerminalCount(
          mapping.reviewedMaster ?? instance.target.masterName,
          instance.terminals.length,
        )
      : undefined;
  const reviewedModel =
    !reviewed && mapping.reviewedMaster
      ? reviewedExternalBindingForMaster(mapping.reviewedMaster)
      : undefined;
  const parameterBinding = reviewed ?? reviewedModel;
  // A part whose master or model the sources do not define keeps each name
  // as written (Spectre reads `AS` and `as` as two, #2294), except the names
  // its device type defines, which read as that device's own. A repeated
  // name keeps its key, so no two collapse into one.
  const outsideSources =
    (instance.target.kind === "external-subcircuit" && !reviewed) ||
    (instance.target.kind === "model" &&
      !declaredModels.has(instance.target.modelName.toLowerCase()));
  const deviceNames = new Set(
    (
      deviceDescriptor(
        mapping.untyped
          ? untypedParameterSymbol(mapping.untyped.letter)
          : mapping.symbolId,
      )?.parameters ?? []
    ).map((parameter) => parameter.name.toLowerCase()),
  );
  const keepsSpelling = (name: string) =>
    outsideSources && !name.includes("#") && !deviceNames.has(name);
  // Only fold an actual second spelling of the array count (#2447).
  // A lone m is electrical multiplicity. It never sets mismatch. A count
  // of one has no generated m, so any m beside it was also explicit.
  const parallelCount = reviewed?.parameters
    .find((parameter) => parameter.alsoParallelM)
    ?.name.toLowerCase();
  const count = parallelCount && instance.parameters[parallelCount];
  const nonUnitCount = count && parseSpiceNumber(count.rawText)?.value !== 1;
  const repeated =
    nonUnitCount &&
    count.rawText.trim() === instance.parameters.m?.rawText.trim();
  const sourceParameters = Object.entries(instance.parameters).filter(
    ([name]) => !repeated || name !== "m",
  );
  const parameters = Object.fromEntries(
    sourceParameters
      .filter(([name]) => name !== "control-source")
      // A 20 V device's channel is the device's own; export writes it (#1486).
      .filter(
        ([name]) =>
          !reviewed?.fixedParameters?.some(
            (fixed) => fixed.name.toLowerCase() === name.toLowerCase(),
          ),
      )
      .map(([name, parameter]) => {
        const parameterName =
          name === "gain" && mapping.symbolId === "vccs"
            ? "gm"
            : name === "gain" && mapping.symbolId === "ccvs"
              ? "rm"
              : keepsSpelling(name)
                ? (parameter.spelling ?? name)
                : name;
        const reviewedParameter = parameterBinding?.parameters.find(
          (candidate) => candidate.name.toLowerCase() === name.toLowerCase(),
        );
        // Both M and X accept a bare scalar name. Only the SKY130 X call
        // expresses W/L in wrapper units; an M card already uses metres.
        const raw = parameter.rawText;
        const value =
          parameterBinding?.acceptsSpiceScalars &&
          reviewedParameter?.unitHint !== undefined &&
          /^[a-z_][\w.]*$/iu.test(raw)
            ? `{${raw}}`
            : raw;
        if (!reviewed || reviewedParameter?.targetUnit !== "micrometre") {
          return [parameterName, value];
        }
        try {
          const literal = reviewed.acceptsSpiceScalars
            ? parseSpiceNumber(value)
            : undefined;
          return [
            parameterName,
            sky130MicrometresToProjectLength(
              literal ? String(literal.value) : value,
            ),
          ];
        } catch (error) {
          diagnostics.push(
            diagnostic(
              "SPICE_IMPORT_INVALID_REVIEWED_GEOMETRY",
              "error",
              "import",
              error instanceof Error ? error.message : String(error),
              instance.sourceRef,
            ),
          );
          return [parameterName, parameter.rawText];
        }
      }),
  );
  // Catch only values that fixed-channel export or loading would replace.
  const changedFixed = reviewed?.fixedParameters?.find(({ name, value }) => {
    const arg = sourceParameters.find(([key]) => key.toLowerCase() === name);
    return arg && parseSpiceNumber(arg[1].rawText)?.value !== Number(value);
  });
  if (
    reviewed &&
    (changedFixed || reviewedSizeModelled(reviewed, parameters) === false)
  ) {
    diagnostics.push(
      diagnostic(
        "SPICE_IMPORT_INVALID_REVIEWED_GEOMETRY",
        "error",
        "import",
        instance.name +
          " (" +
          reviewed.masterName +
          ") requires " +
          (changedFixed
            ? changedFixed.name + "=" + changedFixed.value
            : reviewed.modelledSizes!.description),
        instance.sourceRef,
      ),
    );
    return null;
  }
  // Canvas array counts imply parallel copies. Native mismatch arguments
  // alone do not. Make the one electrical copy explicit in that case.
  if (nonUnitCount && !instance.parameters.m) parameters.m = "1";
  // A legacy M card names the wrapper but supplies junction geometry in SI.
  if (reviewedModel?.deviceClass === "mos") {
    try {
      Object.assign(
        parameters,
        convertMosJunctionOverrides(
          parameters,
          mosJunctionParameters,
          reviewedModel.parameters,
        ),
      );
    } catch (error) {
      diagnostics.push(
        diagnostic(
          "SPICE_IMPORT_INVALID_REVIEWED_GEOMETRY",
          "error",
          "import",
          error instanceof Error ? error.message : String(error),
          instance.sourceRef,
        ),
      );
    }
  }
  if (
    mapping.symbolId === "voltage-source" ||
    mapping.symbolId === "current-source"
  )
    structureSourceTail(parameters);
  return {
    id: instance.id,
    symbolId: mapping.symbolId,
    sourceRef: instance.sourceRef,
    importProvenance: {
      ...importProvenance(
        instance,
        modelTypeByName,
        declaredModels,
        symbolMappings,
      ),
      ...(mapping.registryId
        ? { symbolMappingRegistryId: mapping.registryId }
        : {}),
      terminalMapping: instance.terminals
        .filter(
          (terminal) =>
            !["vcvs", "vccs", "cccs", "ccvs"].includes(mapping.symbolId) ||
            terminal.position < 2,
        )
        .map((terminal) => ({
          sourcePosition: terminal.position,
          pinName:
            mapping.pinNames?.[terminal.position] ??
            terminal.name ??
            `P${terminal.position + 1}`,
        })),
    },
    placement: null,
    reference: instance.name,
    netlist: {
      ...(netlistBinding ? { binding: netlistBinding } : {}),
      parameters,
    },
  };
}

/**
 * A schematic never holds a device its sheet does not draw, so an import lands
 * every Instance on the canvas instead of staging invisible content behind a
 * later placement step. The shelf is deliberately a legible starting grid, not
 * an analog auto-layout: devices fill a square block in source order, and each
 * Cell Pin waits on its side of it, facing the circuit. Pins on one line
 * facing one way made every wire between them read as a short.
 */
const DOCUMENT_GRID = 10;
const SHELF_MARGIN = 80;
const SHELF_PITCH_X = 180;
const SHELF_PITCH_Y = 140;
const SHELF_MAX_COLUMNS = 8;

type CellPinSide = "top" | "bottom" | "left" | "right";

const SUPPLY_NAME = /^(?:[ad]?vdd|vcc|vpwr|vpos|vplus|pwr)/iu;
const GROUND_NAME = /^(?:[ad]?vss|[ad]?gnd|vee|vgnd|vneg|ground)|^0$/iu;
const OUTPUT_NAME = /^(?:v?o(?:ut)?[pn+-]?|q|qb|qn|y|z)$|^v?out/iu;

/**
 * What a Cell Pin's name alone says it is, as imported Pins are read: a
 * supply, a ground or an output; undefined when the name says nothing.
 */
export function cellPinNameRole(
  name: string,
): "supply" | "ground" | "output" | undefined {
  if (SUPPLY_NAME.test(name)) return "supply";
  if (GROUND_NAME.test(name)) return "ground";
  if (OUTPUT_NAME.test(name)) return "output";
  return undefined;
}

/** Supplies above, grounds below, outputs right and everything else left. A
 * name says it first; otherwise a Net only drains and collectors drive is an
 * output. */
function cellPinSide(
  name: string,
  netId: string,
  nets: readonly Net[],
  instances: readonly Instance[],
): CellPinSide {
  const role = cellPinNameRole(name);
  if (role === "supply") return "top";
  if (role === "ground") return "bottom";
  if (role === "output") return "right";
  let drives = 0;
  let senses = 0;
  for (const terminal of nets.find((net) => net.id === netId)?.terminals ??
    []) {
    const instance = instances.find(
      (candidate) => candidate.id === terminal.instanceId,
    );
    if (!instance) continue;
    const deviceClass = deviceDescriptor(instance.symbolId)?.deviceClass;
    const pin = terminal.pinName.toUpperCase();
    if (
      (deviceClass === "mos" && pin === "D") ||
      (deviceClass === "bjt" && pin === "C") ||
      (deviceClass === "jfet" && pin === "D") ||
      pin === "OUT"
    )
      drives += 1;
    else if (
      (deviceClass === "mos" && pin === "G") ||
      (deviceClass === "bjt" && pin === "B") ||
      (deviceClass === "jfet" && pin === "G") ||
      pin === "IN+" ||
      pin === "IN-"
    )
      senses += 1;
  }
  return drives > 0 && senses === 0 ? "right" : "left";
}

function withShelfPlacements(
  instances: readonly Instance[],
  grid: number,
  sides: ReadonlyMap<string, CellPinSide>,
): Instance[] {
  const margin = snapUpToGrid(SHELF_MARGIN, grid);
  const pitchX = snapUpToGrid(SHELF_PITCH_X, grid);
  const pitchY = snapUpToGrid(SHELF_PITCH_Y, grid);
  const pinPitch = snapUpToGrid(SHELF_PITCH_Y / 2, grid);
  const ports = instances.filter((instance) => instance.symbolId === "port");
  const sideOf = (instance: Instance) => sides.get(instance.id) ?? "left";
  const has = (side: CellPinSide) =>
    ports.some((port) => sideOf(port) === side);
  const deviceCount = instances.length - ports.length;
  const columns = Math.min(
    SHELF_MAX_COLUMNS,
    Math.max(1, Math.ceil(Math.sqrt(deviceCount))),
  );
  const rows = Math.max(1, Math.ceil(deviceCount / columns));
  const left = has("left") ? margin + pitchX : margin;
  const top = has("top") ? margin + pitchY : margin;
  const right = left + (columns - 1) * pitchX;
  const bottom = top + (rows - 1) * pitchY;
  // Rotation turns the Cell Pin's lead, drawn facing east, toward the devices.
  const faces = { top: 90, bottom: 270, left: 0, right: 180 } as const;
  const next = { top: 0, bottom: 0, left: 0, right: 0 };
  let deviceIndex = 0;
  return instances.map((instance) => {
    if (instance.placement !== null) return instance;
    let position;
    let rotation: 0 | 90 | 180 | 270 = 0;
    if (instance.symbolId === "port") {
      const side = sideOf(instance);
      const index = next[side]++;
      rotation = faces[side];
      position =
        side === "top"
          ? { x: left + index * pitchX, y: margin }
          : side === "bottom"
            ? { x: left + index * pitchX, y: bottom + pitchY }
            : {
                x: side === "left" ? margin : right + pitchX,
                y: top + index * pinPitch,
              };
    } else {
      position = {
        x: left + (deviceIndex % columns) * pitchX,
        y: top + Math.floor(deviceIndex / columns) * pitchY,
      };
      deviceIndex += 1;
    }
    return {
      ...instance,
      placement: { position, rotation, mirror: "none" as const },
    };
  });
}

function snapUpToGrid(value: number, grid: number): number {
  return Math.ceil(value / grid) * grid;
}

/** A common imported fourth node becomes the Cell's default for later MOSes. */
function importedMosBulkDefaults(
  instances: readonly Instance[],
  nets: readonly Net[],
): SchematicDocument["mosBulkDefaults"] {
  const defaults: NonNullable<SchematicDocument["mosBulkDefaults"]> = {};
  for (const kind of ["nmos", "pmos"] as const) {
    const mosInstances = instances.filter(
      (instance) => deviceDescriptor(instance.symbolId)?.mosBulkClass === kind,
    );
    if (mosInstances.length === 0) continue;
    const bulkNetIds = mosInstances.map((instance) =>
      nets
        .filter((net) =>
          net.terminals.some(
            (terminal) =>
              terminal.instanceId === instance.id && terminal.pinName === "B",
          ),
        )
        .map((net) => net.id),
    );
    const netId = bulkNetIds[0]?.[0];
    if (
      netId &&
      bulkNetIds.every((ids) => ids.length === 1 && ids[0] === netId)
    ) {
      defaults[kind === "nmos" ? "nmosNetId" : "pmosNetId"] = netId;
    }
  }
  return defaults.nmosNetId || defaults.pmosNetId ? defaults : undefined;
}

function isMutualInductor(instance: CircuitInstanceIR): boolean {
  return (
    instance.target.kind === "primitive" &&
    instance.target.family === "mutual-inductor"
  );
}

/**
 * Each `K` card of the Cell as a coupling of the two inductors it names, by
 * the card's own name and coupling text. SPICE dots an inductor at its first
 * node, so each member is dotted at the pin that node landed on. A card that
 * cannot be one coupling of two of the Cell's inductors is left out with a
 * warning saying why, as a part without a Symbol is. A coupling Spectre
 * wrote keeps the name it wrote (TF1), which its SPICE form starts with the
 * K a K element needs (KTF1).
 */
function importedInductorCouplings(
  cell: CircuitCellIR,
  documentId: string,
  importedInstanceById: ReadonlyMap<string, Instance>,
  diagnostics: SpiceDiagnostic[],
  spectreFileIds: ReadonlySet<string>,
  spectreCouplings: ReadonlySet<string>,
): NonNullable<SchematicDocument["inductorCouplings"]> {
  const couplings: NonNullable<SchematicDocument["inductorCouplings"]> = [];
  for (const card of cell.instances.filter(isMutualInductor)) {
    const name =
      spectreFileIds.has(card.sourceRef.fileId) &&
      /^k/iu.test(card.name) &&
      spectreCouplings.has(card.name.slice(1)) &&
      !spectreCouplings.has(card.name)
        ? card.name.slice(1)
        : card.name;
    const skip = (reason: string) => {
      diagnostics.push(
        diagnostic(
          "SPICE_IMPORT_COUPLING_SKIPPED",
          "warning",
          "import",
          `${card.name} is not imported: ${reason}`,
          card.sourceRef,
        ),
      );
    };
    const names = (card.parameters.inductors?.rawText ?? "")
      .split(/\s+/u)
      .filter(Boolean);
    const k = card.parameters.coupling?.rawText.trim();
    if (names.length !== 2) {
      skip(
        `it couples ${names.length} inductors, and a coupling joins exactly two`,
      );
      continue;
    }
    if (!k) {
      skip("it has no coupling value");
      continue;
    }
    const members = names.map((name) => {
      const source = cell.instances.find(
        (candidate) => candidate.name.toLowerCase() === name.toLowerCase(),
      );
      const imported = source && importedInstanceById.get(source.id);
      const dotPin = imported?.importProvenance?.terminalMapping?.find(
        (terminal) => terminal.sourcePosition === 0,
      )?.pinName;
      return source?.target.kind === "primitive" &&
        source.target.family === "inductor" &&
        imported &&
        dotPin
        ? { name, member: { instanceId: imported.id, dotPin } }
        : { name, member: null };
    });
    const missing = members.find((entry) => !entry.member);
    if (missing) {
      skip(`${missing.name} is not an inductor of ${cell.name}`);
      continue;
    }
    const [first, second] = members.map((entry) => entry.member!) as [
      { instanceId: string; dotPin: string },
      { instanceId: string; dotPin: string },
    ];
    if (first.instanceId === second.instanceId) {
      skip(`it couples ${names[0]} with itself`);
      continue;
    }
    const pair = couplings.find((coupling) =>
      coupling.members.every(
        (member) =>
          member.instanceId === first.instanceId ||
          member.instanceId === second.instanceId,
      ),
    );
    if (pair) {
      skip(`${pair.name} already couples ${names[0]} and ${names[1]}`);
      continue;
    }
    const named = couplings.find(
      (coupling) => coupling.name.toLowerCase() === name.toLowerCase(),
    );
    if (named || name.length > 64 || k.length > 256) {
      skip(
        named
          ? `another coupling is already named ${named.name}`
          : "its name or coupling value is too long",
      );
      continue;
    }
    couplings.push({
      id: deriveStableId("inductor-coupling", documentId, card.id),
      name,
      members: [first, second],
      k,
    });
  }
  return couplings;
}

function importDocument(
  cell: CircuitCellIR,
  diagnostics: SpiceDiagnostic[],
  modelTypeByName: ReadonlyMap<string, string>,
  declaredModels: ReadonlySet<string>,
  options: SpiceImportOptions,
  builtInBodies: ReadonlyMap<string, ImportedBody>,
  spectreFileIds: ReadonlySet<string>,
  spectreCouplings: ReadonlySet<string>,
  localCells: ReadonlySet<string>,
): SchematicDocument {
  const symbolMappings = options.symbolMappings ?? [];
  const externalSymbolMappings = [
    ...symbolMappings,
    ...(options.externalSymbolMappings ?? []),
  ];
  const namingProfile = options.namingProfile ?? "native";
  const documentId = importedDocumentId(cell.name);
  const visibleInstances = cell.instances.filter((instance) => {
    if (instance.terminals.length > 0) return true;
    // A K card becomes a coupling of the inductors it names, below.
    if (isMutualInductor(instance)) return false;
    diagnostics.push(
      diagnostic(
        "SPICE_IMPORT_NON_VISUAL_INSTANCE",
        "warning",
        "import",
        `Structural instance ${instance.name} has no electrical terminals and remains in transient Circuit IR only`,
        instance.sourceRef,
      ),
    );
    return false;
  });
  const instances = visibleInstances
    .map((instance) =>
      importInstance(
        instance,
        diagnostics,
        modelTypeByName,
        declaredModels,
        instance.target.kind === "external-subcircuit"
          ? externalSymbolMappings
          : symbolMappings,
        builtInBodies,
        spectreFileIds.has(instance.sourceRef.fileId),
        options.undeclaredModels === "give-type",
        localCells,
      ),
    )
    .filter((instance): instance is Instance => instance !== null);
  const importedInstanceById = new Map(
    instances.map((instance) => [instance.id, instance]),
  );
  // The two output pins are drawn terminals; E/G's control nodes and F/H's
  // probe are typed relations, not extra visible pins on the source glyph.
  for (const source of visibleInstances) {
    const imported = importedInstanceById.get(source.id);
    if (!imported?.netlist) continue;
    if (source.target.kind !== "primitive") continue;
    if (source.target.family === "vcvs" || source.target.family === "vccs") {
      const positiveNetId = source.terminals[2]?.netId;
      const negativeNetId = source.terminals[3]?.netId;
      imported.netlist.control = {
        kind: "voltage",
        ...(positiveNetId ? { positiveNetId } : {}),
        ...(negativeNetId ? { negativeNetId } : {}),
      };
    } else if (
      source.target.family === "cccs" ||
      source.target.family === "ccvs"
    ) {
      const probe = source.parameters["control-source"]?.rawText;
      const sensorInstanceId = visibleInstances.find(
        (candidate) => candidate.name.toLowerCase() === probe?.toLowerCase(),
      )?.id;
      imported.netlist.control = {
        kind: "current",
        ...(sensorInstanceId ? { sensorInstanceId } : {}),
      };
    }
  }
  const groundNetIds = new Set(
    cell.nets.filter((net) => net.name === "0").map((net) => net.id),
  );
  /** The pin a call's node meets, or null where it meets none. */
  const pinAt = (
    instance: CircuitInstanceIR,
    terminal: CircuitInstanceIR["terminals"][number],
  ): string | null => {
    const imported = importedInstanceById.get(instance.id);
    if (!imported) return null;
    const body = calledBuiltInBody(instance, builtInBodies);
    if (body)
      return builtInBodyPin(
        body,
        terminal.position,
        groundNetIds.has(terminal.netId),
      );
    if (
      ["vcvs", "vccs", "cccs", "ccvs"].includes(imported.symbolId) &&
      terminal.position >= 2
    )
      return null;
    return String(
      imported.importProvenance?.terminalMapping?.find(
        (candidate) => candidate.sourcePosition === terminal.position,
      )?.pinName ?? `P${terminal.position + 1}`,
    );
  };
  const controlNetIds = new Set(
    instances.flatMap((instance) =>
      instance.netlist?.control?.kind === "voltage"
        ? [
            instance.netlist.control.positiveNetId,
            instance.netlist.control.negativeNetId,
          ]
        : [],
    ),
  );
  const nets: Net[] = cell.nets
    .map((net) => ({
      id: net.id,
      terminals: visibleInstances.flatMap((instance) =>
        instance.terminals.flatMap((terminal) => {
          const pinName =
            terminal.netId === net.id ? pinAt(instance, terminal) : null;
          return pinName === null ? [] : [{ instanceId: instance.id, pinName }];
        }),
      ),
    }))
    // A ground that only supplies left unbound reached would still make
    // the Cell reach ground, and its export add a ground pin; it goes too.
    .filter(
      (net) =>
        net.terminals.length > 0 ||
        !groundNetIds.has(net.id) ||
        controlNetIds.has(net.id) ||
        cell.ports.some((port) => port.netId === net.id) ||
        !visibleInstances.some(
          (instance) =>
            calledBuiltInBody(instance, builtInBodies) &&
            instance.terminals.some((terminal) => terminal.netId === net.id),
        ),
    );
  const keptNetIds = new Set(nets.map((net) => net.id));
  // A switch reads its control against the Cell's ground, which a Cell
  // printed as a subcircuit takes as a pin (VSS): the node its card passes
  // there is claimed as ground, as a ground drawn on it would be, so the
  // switch reads the same node again.
  const blockGroundNetIds = new Set<string>();
  const phaseLabels: { instanceId: string; name: string }[] = [];
  for (const instance of visibleInstances) {
    const body = calledBuiltInBody(instance, builtInBodies);
    if (!body || !importedInstanceById.has(instance.id)) continue;
    for (const terminal of instance.terminals) {
      const port = body.ports[terminal.position];
      if (!port) continue;
      if ("ground" in port && !groundNetIds.has(terminal.netId))
        blockGroundNetIds.add(terminal.netId);
      // A part clocked by its label, as a chopper is, names the node.
      const net = cell.nets.find((item) => item.id === terminal.netId);
      if ("phase" in port && net)
        phaseLabels.push({
          instanceId: instance.id,
          name: importedNetName(net.name, net.scope, namingProfile).name,
        });
    }
  }
  const formalTerminals = cell.ports.map((port, index) => {
    const importedPortName = importedNetName(
      port.name,
      cell.nets.find((net) => net.id === port.netId)?.scope ?? "local",
      namingProfile,
    ).name;
    const interfaceInstanceId = deriveStableId(
      "cell-pin",
      documentId,
      String(index),
      importedPortName,
    );
    instances.push({
      id: interfaceInstanceId,
      symbolId: "port",
      placement: null,
    });
    const net = nets.find((candidate) => candidate.id === port.netId);
    net?.terminals.push({ instanceId: interfaceInstanceId, pinName: "P" });
    return {
      id: deriveStableId(
        "cell-terminal",
        documentId,
        String(index),
        importedPortName,
      ),
      name: importedPortName,
      netId: port.netId,
      direction: "passive" as const,
      interfaceInstanceIds: [interfaceInstanceId],
    };
  });
  const mosBulkDefaults = importedMosBulkDefaults(instances, nets);
  const inductorCouplings = importedInductorCouplings(
    cell,
    documentId,
    importedInstanceById,
    diagnostics,
    spectreFileIds,
    spectreCouplings,
  );
  const placed = withShelfPlacements(
    instances,
    DOCUMENT_GRID,
    new Map(
      formalTerminals.flatMap((terminal) => {
        const [pin] = terminal.interfaceInstanceIds;
        return pin
          ? [
              [
                pin,
                cellPinSide(terminal.name, terminal.netId, nets, instances),
              ] as const,
            ]
          : [];
      }),
    ),
  );
  const labelOffset = { x: 0, y: -4 * DOCUMENT_GRID };
  return {
    id: documentId,
    name: cell.name,
    revision: 0,
    sourceBinding: { cellName: cell.name, sourceRef: cell.sourceRef },
    sourceStatus: "in-sync",
    importReference: {
      files: [],
      // Every net kept is one of the Cell's.
      nets: nets.flatMap((net) => {
        const source = cell.nets.find((candidate) => candidate.id === net.id);
        if (!source) return [];
        const name = importedNetName(source.name, source.scope, namingProfile);
        return {
          id: source.id,
          name: name.name,
          scope: name.scope,
          terminals: net.terminals.map((terminal) => {
            const mapping = importedInstanceById
              .get(terminal.instanceId)
              ?.importProvenance?.terminalMapping?.find(
                (entry) => entry.pinName === terminal.pinName,
              );
            return mapping
              ? {
                  instanceId: terminal.instanceId,
                  sourcePosition: mapping.sourcePosition,
                }
              : { instanceId: terminal.instanceId, pinName: terminal.pinName };
          }),
        };
      }),
    },
    netlist: {
      name: cell.name,
      pinOrder: "authored",
      terminals: formalTerminals,
      formalParameters: cell.parameters.map((parameter) => ({
        name: parameter.name,
        defaultValue: parameter.rawText,
      })),
    },
    instances: placed,
    nets,
    ...(mosBulkDefaults ? { mosBulkDefaults } : {}),
    ...(inductorCouplings.length ? { inductorCouplings } : {}),
    connectivityEvidence: cell.nets.flatMap((net) => {
      if (!keptNetIds.has(net.id)) return [];
      const importedName = importedNetName(net.name, net.scope, namingProfile);
      return [
        ...(importedName.name
          ? [
              importedName.scope === "global"
                ? {
                    id: deriveStableId(
                      "connectivity-evidence",
                      documentId,
                      "global-declaration",
                      net.id,
                      importedName.name,
                    ),
                    kind: "name-claim" as const,
                    netId: net.id,
                    name: importedName.name,
                    owner: {
                      kind: "global-declaration" as const,
                      sourceNetId: net.id,
                    },
                    scope: "global" as const,
                    // A global the Cell also takes as a Pin is the supply the
                    // Pin states (Analog Canvas writes a supply port so), one
                    // node under one name, not a Pin on a Global Net.
                    ...(importedName.name === "0"
                      ? { powerDomain: "ground" as const }
                      : cell.ports.some((port) => port.netId === net.id)
                        ? { powerDomain: "vdd" as const }
                        : {}),
                  }
                : {
                    id: deriveStableId(
                      "connectivity-evidence",
                      documentId,
                      "net-name-hint",
                      net.id,
                      net.name,
                    ),
                    kind: "net-name-hint" as const,
                    netId: net.id,
                    sourceName: importedName.sourceName,
                    origin: "spice-import" as const,
                  },
            ]
          : []),
        ...(importedName.scope === "global" &&
        importedName.sourceName !== importedName.name
          ? [
              {
                id: deriveStableId(
                  "connectivity-evidence",
                  documentId,
                  "net-name-hint",
                  net.id,
                  importedName.sourceName,
                ),
                kind: "net-name-hint" as const,
                netId: net.id,
                sourceName: importedName.sourceName,
                origin: "spice-import" as const,
              },
            ]
          : []),
        ...[net.id].map((sourceNetId) => ({
          id: deriveStableId(
            "connectivity-evidence",
            documentId,
            "spice-source",
            net.id,
            sourceNetId,
          ),
          kind: "spice-source" as const,
          netId: net.id,
          sourceNetId,
        })),
        ...(blockGroundNetIds.has(net.id)
          ? [
              {
                id: deriveStableId(
                  "connectivity-evidence",
                  documentId,
                  "block-ground",
                  net.id,
                ),
                kind: "name-claim" as const,
                netId: net.id,
                name: "0",
                owner: {
                  kind: "global-declaration" as const,
                  sourceNetId: net.id,
                },
                scope: "global" as const,
                powerDomain: "ground" as const,
              },
            ]
          : []),
      ];
    }),
    routes: [],
    junctions: [],
    annotations: phaseLabels.map(({ instanceId, name }) => {
      const position = placed.find((item) => item.id === instanceId)?.placement
        ?.position ?? { x: 0, y: 0 };
      return {
        id: deriveStableId("annotation", documentId, "phase", instanceId),
        kind: "instance-label" as const,
        content: { runs: [{ kind: "text" as const, value: name }] },
        anchor: {
          kind: "object" as const,
          objectId: instanceId,
          localOffset: labelOffset,
          fallbackPosition: {
            x: position.x + labelOffset.x,
            y: position.y + labelOffset.y,
          },
        },
        alignment: "middle" as const,
        rotation: 0 as const,
        locked: false,
      };
    }),
    presentation: {
      styleProfileId: "razavi-textbook-v1",
      grid: DOCUMENT_GRID,
      compactness: "normal",
    },
    layoutGroups: [],
    constraints: [],
    noConnects: [],
  };
}

/** The file-level statements a library keeps beside its bodies. */
const libraryStatement = (statement: SpiceStatement) =>
  statement.kind === "parameter" ||
  statement.kind === "model" ||
  statement.kind === "function" ||
  (statement.kind === "directive" && statement.category === "option");

/**
 * The library bodies the sources define (`libraryBodies`) as the text they
 * are: every statement of each, and the file level's parameters, options,
 * functions and model cards, which their bodies and the circuit's cards
 * read, with the comments between them, in source order. What the circuit
 * itself is (its Cells, the bodies Analog Canvas writes, its own cards)
 * stays out, and so do the comments beside it. Each call of a body is bound
 * to its declared interface, the ports and the parameters its header gives.
 */
function librarySource(
  bundle: SourceBundle,
  library: ReadonlySet<string>,
  spectreFileIds: ReadonlySet<string>,
): {
  source: ProjectModelSource;
  definitions: Map<string, ExternalSubcircuitDefinition>;
} | null {
  const sourceId = deriveStableId("model-source", "library", bundle.entryPath);
  const definitions = new Map<string, ExternalSubcircuitDefinition>();
  const texts: string[] = [];
  for (const syntax of bundle.syntaxFiles) {
    const text = bundle.files.find((file) => file.id === syntax.fileId)?.text;
    if (text === undefined || spectreFileIds.has(syntax.fileId)) continue;
    const open: string[] = [];
    let kept = "";
    let previousEnd: number | null = null;
    for (const statement of syntax.statements) {
      if (statement.kind === "subckt_start") {
        const key = statement.name.toLowerCase();
        open.push(key);
        if (library.has(key) && open.length === 1) {
          definitions.set(key, {
            id: externalDefinitionId(statement.name),
            name: statement.name,
            terminals: statement.ports.map((name, index) => ({
              id: deriveStableId(
                "external-subcircuit-terminal",
                key,
                String(index),
              ),
              name,
              direction: "passive" as const,
            })),
            formalParameters: statement.parameters.map((parameter) => ({
              name: parameter.name,
              defaultValue: parameter.rawText,
            })),
            interfaceStatus: "declared",
            implementation: { kind: "source", sourceId, entry: statement.name },
          });
        }
      }
      // A definition inside another stays inside it.
      const [outermost] = open;
      const keep =
        outermost === undefined
          ? libraryStatement(statement)
          : library.has(outermost);
      if (statement.kind === "subckt_end") open.pop();
      const { start, end } = statement.sourceRef;
      if (keep)
        kept +=
          previousEnd === null
            ? `${kept ? "\n" : ""}${text.slice(start.offset, end.offset)}`
            : text.slice(previousEnd, end.offset);
      previousEnd = keep ? end.offset : null;
    }
    if (kept) texts.push(`${kept}\n`);
  }
  if (!definitions.size) return null;
  return {
    source: {
      id: sourceId,
      language: "spice",
      entry: "library.spice",
      files: [{ path: "library.spice", text: texts.join("\n") }],
      dependencies: [],
      revision: 1,
    },
    definitions,
  };
}

/**
 * A call's parameters named as the body's header names them (`W` where the
 * card reads `w`), so the call prints as it was written.
 */
function formallyNamed(
  parameters: Readonly<Record<string, string>>,
  definition: ExternalSubcircuitDefinition,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(parameters).map(([name, value]) => [
      definition.formalParameters.find(
        (formal) => formal.name.toLowerCase() === name,
      )?.name ?? name,
      value,
    ]),
  );
}

/** Only the bound definition can select a different master. An explicit
 * drawing override alone cannot rename the source call. */
function boundMasterName(
  instance: Instance,
  provenance: NonNullable<Instance["importProvenance"]>,
): string {
  const source = provenance.sourceMasterName;
  const binding = instance.netlist?.binding;
  if (
    binding?.kind !== "external-subcircuit" ||
    binding.definitionId === externalDefinitionId(source)
  )
    return source;
  const mapped = reviewedExternalBindingById(
    provenance.symbolMappingRegistryId,
  );
  return mapped &&
    binding.definitionId === externalDefinitionId(mapped.masterName)
    ? mapped.masterName
    : source;
}

/**
 * Records a stable document link for an imported `X` instance. Typed
 * `netlist.binding` is the navigation authority; import provenance retains the
 * source spelling without becoming an electrical runtime fallback.
 */
function bindImportedChildDocuments(
  documents: readonly SchematicDocument[],
  libraryDefinitions: ReadonlyMap<
    string,
    ExternalSubcircuitDefinition
  > = new Map(),
): {
  documents: SchematicDocument[];
  externalSubcircuitDefinitions: ExternalSubcircuitDefinition[];
} {
  const documentIdByCellName = new Map(
    documents.flatMap((document) => {
      const cellName = document.sourceBinding?.cellName;
      return cellName ? [[cellName.toLowerCase(), document.id] as const] : [];
    }),
  );
  const externalDefinitions = new Map<string, ExternalSubcircuitDefinition>();
  const boundDocuments: SchematicDocument[] = documents.map((document) => ({
    ...document,
    instances: document.instances.map((instance) => {
      const referencedInstance = { ...instance };
      const isImportedChild = instance.importProvenance?.kind === "subcircuit";
      const isImportedExternal =
        instance.netlist?.binding?.kind === "external-subcircuit";
      if (!isImportedChild && !isImportedExternal) {
        return referencedInstance;
      }
      const childDocumentId = isImportedChild
        ? documentIdByCellName.get(
            instance.importProvenance!.sourceMasterName.toLowerCase(),
          )
        : undefined;
      const externalDefinition = !childDocumentId
        ? (() => {
            const provenance = instance.importProvenance;
            if (!provenance) return undefined;
            const masterName = boundMasterName(instance, provenance);
            const key = masterName.toLowerCase();
            const sourceTerminals = (provenance.terminalMapping ?? []).toSorted(
              (left, right) => left.sourcePosition - right.sourcePosition,
            );
            const native =
              provenance.kind === "model"
                ? reviewedExternalBindingForTerminalCount(
                    provenance.sourceMasterName,
                    sourceTerminals.length,
                    "external-model",
                  )
                : undefined;
            const used = externalDefinitions.get(key);
            if (
              used &&
              Boolean(used.nativeDeviceClass) !==
                (native?.deviceClass === "diode")
            ) {
              throw new Error(
                `Cannot import both D and X calls named ${provenance.sourceMasterName}. Rename one of the models.`,
              );
            }
            const existing =
              used ?? (native ? undefined : libraryDefinitions.get(key));
            if (existing) {
              externalDefinitions.set(key, existing);
              return existing;
            }
            const reviewed =
              native ??
              reviewedExternalBindingForTerminalCount(
                masterName,
                sourceTerminals.length,
              );
            const definition: ExternalSubcircuitDefinition = {
              id: externalDefinitionId(masterName),
              name: masterName,
              ...(native?.deviceClass === "diode"
                ? { nativeDeviceClass: "diode" as const }
                : {}),
              terminals: sourceTerminals.map((terminal, index) => ({
                id: deriveStableId(
                  "external-subcircuit-terminal",
                  key,
                  String(index),
                ),
                name:
                  reviewed?.terminals[index]?.targetName ?? terminal.pinName,
                direction: "passive" as const,
              })),
              formalParameters:
                reviewed?.parameters.map(capturedExternalParameter) ?? [],
              interfaceStatus: reviewed ? "declared" : "inferred-positional",
            };
            externalDefinitions.set(key, definition);
            return definition;
          })()
        : undefined;
      return {
        ...referencedInstance,
        importProvenance: {
          ...instance.importProvenance,
          status:
            childDocumentId ||
            externalDefinition?.implementation ||
            (isImportedExternal &&
              Boolean(instance.importProvenance?.symbolMappingRegistryId))
              ? ("resolved" as const)
              : ("missing" as const),
        } as NonNullable<Instance["importProvenance"]>,
        netlist: instance.netlist
          ? {
              ...instance.netlist,
              ...(externalDefinition?.implementation
                ? {
                    parameters: formallyNamed(
                      instance.netlist.parameters,
                      externalDefinition,
                    ),
                  }
                : {}),
              binding: childDocumentId
                ? {
                    kind: "subcircuit" as const,
                    childDocumentId,
                  }
                : {
                    kind: "external-subcircuit" as const,
                    definitionId: externalDefinition!.id,
                  },
            }
          : undefined,
      };
    }),
  }));
  return {
    documents: boundDocuments,
    externalSubcircuitDefinitions: [...externalDefinitions.values()],
  };
}

/**
 * The library bodies `libraryBodies` names that the SPICE sources define,
 * less a built-in body; none where the circuit would be left without a top.
 */
function libraryCells(
  ir: CircuitIR,
  options: SpiceImportOptions,
  isBody: (name: string) => boolean,
  spectreFileIds: ReadonlySet<string>,
): Set<string> {
  const named = new Set(
    (options.libraryBodies ?? []).map((name) => name.toLowerCase()),
  );
  const library = new Set(
    ir.cells
      .filter(
        (cell) =>
          named.has(cell.name.toLowerCase()) &&
          !isBody(cell.name) &&
          !spectreFileIds.has(cell.sourceRef.fileId),
      )
      .map((cell) => cell.name.toLowerCase()),
  );
  return ir.topCells.some(
    (name) => !isBody(name) && !library.has(name.toLowerCase()),
  )
    ? library
    : new Set();
}

function sourceProjectName(bundle: SourceBundle): string {
  const filename = bundle.entryPath.split("/").at(-1) ?? bundle.entryPath;
  return filename.replace(/\.[^.]+$/u, "") || "Imported SPICE";
}

function importCircuitIR(
  ir: CircuitIR,
  bundle: SourceBundle,
  inputDiagnostics: readonly SpiceDiagnostic[] = [],
  options: SpiceImportOptions = {},
): { project: CircuitProject; diagnostics: SpiceDiagnostic[] } {
  const diagnostics = [...inputDiagnostics];
  // A Cell reads its own cards, then the file's; never another Cell's.
  const cardsRead = (cellName: string) => [
    ...ir.models.filter((model) => model.cell === undefined),
    ...ir.models.filter((model) => model.cell === cellName),
  ];
  const typesElsewhere = [
    ...[ICS55_MOS_MODELS, GPDK045_MOS_MODELS].flatMap((models) =>
      Object.entries(models).flatMap(
        ([type, names]: [string, readonly string[]]) =>
          names.map((name) => [name, type] as const),
      ),
    ),
    ...[...(options.modelTypes ?? [])].map(
      ([name, type]) => [name.toLowerCase(), type.toLowerCase()] as const,
    ),
  ];
  const modelTypesOf = (cellName: string) =>
    new Map([
      ...typesElsewhere,
      ...cardsRead(cellName).map(
        (model) =>
          [model.name.toLowerCase(), model.modelType.toLowerCase()] as const,
      ),
    ]);
  // A card declares a model, a binned `nch.1` its group `nch` too; a type
  // from elsewhere only draws it.
  const declaredModelsOf = (cellName: string) =>
    new Set(
      [
        ...cardsRead(cellName).map((model) => model.name),
        ...(options.declaredModelNames ?? []),
      ].flatMap((name) => modelGroupNames(name.toLowerCase())),
    );
  const builtInBodies = new Map<string, ImportedBody>([
    // A call the sources give no definition for is all a called block's
    // calls are; a Cell of that name is the author's own.
    ...(options.calledBlocks ?? []).flatMap((block) =>
      ir.cells.some(
        (cell) => cell.name.toLowerCase() === block.name.toLowerCase(),
      )
        ? []
        : [[builtInBodyKey("call", block.name), block] as const],
    ),
    ...(options.builtInBodies ?? [])
      .filter((body) => {
        const definitions = (
          body.kind === "subcircuit" ? ir.cells : ir.models
        ).filter(
          (definition) =>
            definition.name.toLowerCase() === body.name.toLowerCase(),
        );
        const matches = (
          candidate: SpiceBuiltInBody,
          definition: (typeof definitions)[number],
        ) =>
          bundle.files.some(
            (file) =>
              file.id === definition.sourceRef.fileId &&
              file.path === normalizeSourcePath(candidate.source.path),
          ) && definition.sourceRef.start.line === candidate.source.line;
        // Only the active definition may authorize a built-in. Model names can
        // occur in several Cells: keep ordinary bindings if any definition is
        // custom, rather than applying one Cell's model to another.
        return (
          definitions.some((definition) => matches(body, definition)) &&
          definitions.every((definition) =>
            (options.builtInBodies ?? []).some(
              (candidate) =>
                candidate.kind === body.kind &&
                candidate.name.toLowerCase() === body.name.toLowerCase() &&
                matches(candidate, definition),
            ),
          )
        );
      })
      .map((body) => [builtInBodyKey(body.kind, body.name), body] as const),
  ]);
  // A built-in body imports as the part each call of it is, not as a Cell.
  const isBody = (name: string) =>
    builtInBodies.has(builtInBodyKey("subcircuit", name));
  const spectreFileIds = new Set(
    bundle.files
      .filter((file) =>
        isSpectreSource(
          options.originalSources?.find(
            (input) => normalizeSourcePath(input.path) === file.path,
          ) ?? { path: file.path, bytes: new TextEncoder().encode(file.text) },
        ),
      )
      .map((file) => file.id),
  );
  // The names Spectre gives its couplings, as the sources were written.
  const spectreCouplings = new Set(
    (options.originalSources ?? [])
      .filter(isSpectreSource)
      .flatMap((input) =>
        [
          ...decodeSourceContent(input.bytes).text.matchAll(
            /^[ \t]*([^\s(]+)[ \t]+mutual_inductor\b/gimu,
          ),
        ].map((match) => match[1]!),
      ),
  );
  const library = libraryCells(ir, options, isBody, spectreFileIds);
  const inLibrary = (name: string) => library.has(name.toLowerCase());
  const cells = withFileParameters(
    ir,
    ir.cells.filter((cell) => !isBody(cell.name) && !inLibrary(cell.name)),
    diagnostics,
  ).map((cell) => ({
    ...cell,
    // A call of a library body calls it as the external subcircuit it is.
    instances: cell.instances.map((instance) =>
      instance.target.kind === "subcircuit" &&
      inLibrary(instance.target.cellName)
        ? {
            ...instance,
            target: {
              kind: "external-subcircuit" as const,
              masterName: instance.target.cellName,
            },
          }
        : instance,
    ),
  }));
  const kept = library.size
    ? librarySource(bundle, library, spectreFileIds)
    : null;
  const topCell =
    ir.topCells.find((name) => !isBody(name) && !inLibrary(name)) ??
    cells[0]?.name;
  // A filtered library Cell can carry the only occurrence of a global name.
  const additionalGlobals: CircuitCellIR["nets"] = [];
  if (cells.length < ir.cells.length) {
    const present = new Set(
      cells.flatMap((cell) =>
        cell.nets
          .filter(({ scope }) => scope === "global")
          .map(({ name }) => name.toLowerCase()),
      ),
    );
    for (const cell of ir.cells) {
      if (!isBody(cell.name) && !inLibrary(cell.name)) continue;
      for (const net of cell.nets) {
        const name = net.name.toLowerCase();
        if (net.scope !== "global" || name === "0" || present.has(name))
          continue;
        additionalGlobals.push(net);
        present.add(name);
      }
    }
  }
  const localCells = new Set(ir.cells.map((cell) => cell.name.toLowerCase()));
  const importedDocuments = cells.map((cell) =>
    importDocument(
      cell.name === topCell && additionalGlobals.length
        ? { ...cell, nets: [...cell.nets, ...additionalGlobals] }
        : cell,
      diagnostics,
      modelTypesOf(cell.name),
      declaredModelsOf(cell.name),
      options,
      builtInBodies,
      spectreFileIds,
      spectreCouplings,
      localCells,
    ),
  );
  const { documents, externalSubcircuitDefinitions } =
    bindImportedChildDocuments(importedDocuments, kept?.definitions);
  if (options.callReferences?.size) {
    const paths = new Map(bundle.files.map(({ id, path }) => [id, path]));
    for (const instance of documents.flatMap(
      (document) => document.instances,
    )) {
      if (instance.importProvenance?.kind !== "opaque" || !instance.sourceRef)
        continue;
      const written = options.callReferences.get(
        `${paths.get(instance.sourceRef.fileId)}:${instance.sourceRef.start.line}`,
      );
      if (written) instance.reference = written;
    }
  }
  for (const document of documents) {
    document.importReference!.files = bundle.files.map((file) => ({
      fileId: file.id,
    }));
  }
  const topDocument = documents.find(
    (document) =>
      document.sourceBinding?.cellName.toLowerCase() === topCell?.toLowerCase(),
  );
  if (!topDocument)
    throw new Error("Circuit IR has no importable top Document");
  const name = topCell ?? sourceProjectName(bundle);
  const entryHash = bundle.files.find(
    (file) => file.id === bundle.entryFileId,
  )?.hash;
  // Cards of unknown type, drawn with the Project's boxes of their family;
  // one finding names them and how to draw each as the device it is.
  const placedInstances = documents.flatMap((document) => document.instances);
  const untyped = untypedComponents(
    new Set(placedInstances.map(({ symbolId }) => symbolId)),
  );
  const untypedFinding = untypedDeviceDiagnostic(
    placedInstances,
    options.undeclaredModels === "give-type",
  );
  if (untypedFinding) diagnostics.push(untypedFinding);
  const project = CircuitProjectSchema.parse({
    schemaVersion: CURRENT_MODEL_SCHEMA_VERSION,
    id: deriveStableId("project", bundle.entryPath, entryHash ?? "missing"),
    name: `${name} (SPICE Import)`,
    source: {
      entry: bundle.entryPath,
      dialect: ir.dialect,
      sourcePolicy: "copy",
      files: bundle.files.map((file) => {
        const original = options.originalSources?.find(
          (input) => normalizeSourcePath(input.path) === file.path,
        );
        const originalContent = original
          ? decodeSourceContent(original.bytes)
          : undefined;
        return {
          id: file.id,
          path: file.path,
          hash: file.hash,
          content: { text: file.text, encoding: file.encoding },
          ...(originalContent &&
          (originalContent.text !== file.text ||
            originalContent.encoding !== file.encoding)
            ? { originalContent }
            : {}),
        };
      }),
    },
    symbolLibrary: { ...CURRENT_SYMBOL_LIBRARY_LOCK },
    structureRevision: 0,
    topDocumentId: topDocument.id,
    documents,
    externalSubcircuitDefinitions,
    ...(untyped.length ? { componentDefinitions: untyped } : {}),
    // Kept where a call is bound to it.
    ...(kept &&
    externalSubcircuitDefinitions.some(
      (definition) => definition.implementation?.kind === "source",
    )
      ? { modelSources: [kept.source] }
      : {}),
    simulationFolders: [],
  });
  return { project, diagnostics };
}

/** A device the source writes correctly and Canvas has no part for. */
const UNDRAWN: ReadonlySet<string> = new Set([
  "SPICE_IMPORT_UNSUPPORTED_SYMBOL",
  SPICE_NONLINEAR_SOURCE,
]);

type KeptBody = { cell: CircuitCellIR; holds?: string };

const holdsLine = (cell: CircuitCellIR, ref: SourceSpan | undefined) =>
  ref !== undefined &&
  ref.fileId === cell.sourceRef.fileId &&
  ref.start.line >= cell.sourceRef.start.line &&
  ref.end.line <= cell.sourceRef.end.line;

const inBodies = (
  bodies: ReadonlyMap<string, KeptBody>,
  item: SpiceDiagnostic,
) => [...bodies.values()].some(({ cell }) => holdsLine(cell, item.sourceRef));

/**
 * The called subcircuits that hold a device Canvas cannot draw, such as a
 * behavioral source or a POLY one, with all they call. Refusing the whole
 * netlist for a macro model's inside would lose the circuit around it, so
 * each stays the text it is and its calls are blocks bound to that.
 */
function undrawnBodies(
  ir: CircuitIR,
  diagnostics: readonly SpiceDiagnostic[],
): Map<string, KeptBody> {
  const kept = new Map<string, KeptBody>();
  const cells = new Map(
    ir.cells.map((cell) => [cell.name.toLowerCase(), cell]),
  );
  const calls = (cell: CircuitCellIR) =>
    cell.instances.flatMap(({ target }) =>
      target.kind === "subcircuit" ? [target.cellName.toLowerCase()] : [],
    );
  const called = new Set(ir.cells.flatMap(calls));
  for (const item of diagnostics) {
    if (item.severity !== "error" || !UNDRAWN.has(item.code)) continue;
    const cell = ir.cells.find((candidate) =>
      holdsLine(candidate, item.sourceRef),
    );
    const key = cell?.name.toLowerCase();
    if (!cell || !key || !called.has(key) || kept.get(key)?.holds) continue;
    kept.set(key, {
      cell,
      holds: item.message.replace(
        /^Statement preserved as opaque: |^Import cannot draw | Replace or remove it, then import again\.$/gu,
        "",
      ),
    });
    for (const open = calls(cell); open.length;) {
      const child = open.pop()!;
      const body = cells.get(child);
      if (!body || kept.has(child)) continue;
      kept.set(child, { cell: body });
      open.push(...calls(body));
    }
  }
  return kept;
}

export function importCompileResult(
  result: SpiceCompileResult,
  options: SpiceImportOptions = {},
): SpiceImportResult {
  if (!result.ir) return { ...result, project: null };
  const limits = importLimitDiagnostics(result.ir);
  if (limits.length)
    return {
      ...result,
      project: null,
      diagnostics: [...result.diagnostics, ...limits],
      successful: false,
    };
  try {
    let imported = importCircuitIR(
      result.ir,
      result.bundle,
      result.diagnostics,
      options,
    );
    const kept = undrawnBodies(result.ir, imported.diagnostics);
    if (kept.size)
      imported = importCircuitIR(
        result.ir,
        result.bundle,
        [
          ...result.diagnostics.filter(
            (item) => !UNDRAWN.has(item.code) || !inBodies(kept, item),
          ),
          ...[...kept.values()].flatMap(({ cell, holds }) =>
            holds
              ? [
                  diagnostic(
                    "SPICE_IMPORT_KEPT_AS_MODEL",
                    "warning",
                    "import",
                    `${cell.name} is kept whole as a model and drawn as a block: ${holds}`,
                    cell.sourceRef,
                  ),
                ]
              : [],
          ),
        ],
        {
          ...options,
          libraryBodies: [
            ...(options.libraryBodies ?? []),
            ...[...kept.values()].map(({ cell }) => cell.name),
          ],
        },
      );
    const hasErrors = imported.diagnostics.some(
      (item) => item.severity === "error",
    );
    return {
      ...result,
      project: hasErrors ? null : imported.project,
      diagnostics: imported.diagnostics,
      successful: !hasErrors,
    };
  } catch (error) {
    // A schema failure's own message is JSON; say its findings.
    const issues = (error as { issues?: { message: string }[] } | null)?.issues;
    // After an error located in the source, this only repeats it.
    const diagnostics = result.diagnostics.some(
      ({ severity }) => severity === "error",
    )
      ? result.diagnostics
      : [
          ...result.diagnostics,
          diagnostic(
            "SPICE_IMPORT_INVALID_PROJECT",
            "error",
            "import",
            issues?.length
              ? [...new Set(issues.map(({ message }) => message))].join("; ")
              : error instanceof Error
                ? error.message
                : String(error),
          ),
        ];
    return { ...result, project: null, diagnostics, successful: false };
  }
}

export async function importSpiceSources(
  inputs: readonly SpiceSourceInput[],
  entryPath: string,
  compileOptions: SpiceCompileOptions = {},
  importOptions: SpiceImportOptions = {},
): Promise<SpiceImportResult> {
  return importCompileResult(
    await compileSpiceSources(inputs, entryPath, compileOptions),
    importOptions,
  );
}
