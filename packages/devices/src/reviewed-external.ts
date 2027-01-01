import type { ExternalSubcircuitDefinition } from "@icm/model";
import type { DeviceParameterDefinition } from "./contract.js";
import { PROCESS_PACKAGES, type PrimitiveLibraryId } from "@icm/model";
import { registerProcessDevices } from "./processes/registry.js";
import { devicePackages } from "./processes/catalog.generated.js";
import { parameterExpressionBody } from "./parameter-expression.js";
import {
  parseSpiceNumber,
  sky130MicrometresToProjectLength,
} from "./geometry-units.js";

export type ReviewedExternalBindingId = `${string}-${string}`;

export interface ReviewedExternalTerminalBinding {
  /** Spelling at the same position in the pinned bundle, if it differs. */
  readonly nativeName?: string;
  /** Public target terminal spelling and order on captured definitions. */
  readonly targetName: string;
  /** Stable local electrical terminal recorded in Net.terminals. */
  readonly pinName: string;
  /** Property terminals have no Symbol pin and cannot be routed on canvas. */
  readonly interaction: "canvas" | "property";
  /**
   * `substrate`: the PDK ties this terminal to the p-substrate, which belongs
   * on ground or the lowest supply; the export warns otherwise
   * (PDK_SUBSTRATE_TERMINAL). `floating`: may be left unconnected.
   */
  readonly role?: "substrate" | "floating";
  /**
   * A rail-backed terminal takes the Cell's supply or the conventional Net
   * when the instance has no explicit connection. A property terminal can
   * select a different Net, including a named process rule.
   */
  readonly supply?: "VDD" | "VSS";
}

export interface ReviewedExternalParameterBinding extends DeviceParameterDefinition {
  /** A version-specific keyword in the generated simulation call. */
  readonly profileCall?: { readonly profileId: string; readonly name: string };
  readonly targetUnit?: "micrometre";
  readonly targetDefaultValue?: string;
  readonly spiceOrder: number;
  /**
   * The X line also gives this count as `m`, the parallel multiplier ngspice
   * and Spectre apply to the call: the wrapper reads the count itself only to
   * scale its mismatch, so a call without `m` is one copy (#2447).
   */
  readonly alsoParallelM?: true;
  readonly numericLimits?: {
    readonly minimum?: number;
    readonly minimumSource?: "PSP103";
    readonly maximum?: number;
    readonly maximumSource?: "PCell";
    readonly widthClearance?: number;
    readonly exclusiveMinimum?: boolean;
    readonly integer?: boolean;
  };
}

/** Save native omission independently of placement seeds and package availability. */
export function capturedExternalParameter(
  parameter: ReviewedExternalParameterBinding,
): ExternalSubcircuitDefinition["formalParameters"][number] {
  if (parameter.targetDefaultValue !== undefined)
    return { name: parameter.name, defaultValue: parameter.targetDefaultValue };
  return {
    name: parameter.name,
    ...(!parameter.required ? { optional: true as const } : {}),
  };
}

export function externalInvocationKind(
  definition: ExternalSubcircuitDefinition,
) {
  return definition.nativeDeviceClass
    ? ("external-model" as const)
    : ("external-subcircuit" as const);
}

/** The Library logic gates a standard cell can stand behind (#1450). */
export type StandardCellGateSymbolId =
  | "inverter"
  | "buffer"
  | "nand-gate"
  | "nand-gate-3"
  | "nand-gate-4"
  | "nor-gate"
  | "nor-gate-3"
  | "nor-gate-4"
  | "and-gate"
  | "and-gate-3"
  | "and-gate-4"
  | "or-gate"
  | "or-gate-3"
  | "or-gate-4"
  | "xor-gate"
  | "xor-gate-3"
  | "xor-gate-4"
  | "xnor-gate"
  | "xnor-gate-3"
  | "xnor-gate-4";

/** Standard-cell libraries whose gate cells a Library gate may take (#1450). */
export type StandardCellLibraryId =
  "sky130_fd_sc_hd" | "sg13g2_stdcell" | "tcbn28hpcplusbwp12t30p140";

export interface ReviewedExternalDeviceBinding {
  readonly id: ReviewedExternalBindingId;
  readonly libraryId: PrimitiveLibraryId | StandardCellLibraryId;
  readonly masterName: string;
  readonly invocationKind: "external-subcircuit" | "external-model";
  readonly symbolId:
    | "nmos"
    | "pmos"
    | "ndmos"
    | "pdmos"
    | "resistor"
    | "capacitor"
    | "inductor"
    | "center-tap-inductor"
    | "mos-varactor"
    | "npn"
    | "pnp"
    | "diode"
    | "schottky-diode"
    | StandardCellGateSymbolId;
  readonly deviceClass:
    "mos" | "resistor" | "capacitor" | "inductor" | "bjt" | "diode" | "logic";
  readonly terminals: readonly ReviewedExternalTerminalBinding[];
  readonly parameters: readonly ReviewedExternalParameterBinding[];
  /** Mutually exclusive ways to specify geometry in the native call. */
  readonly geometryAlternatives?: readonly {
    readonly names: readonly string[];
    readonly allRequired?: true;
  }[];
  /** File in the pinned model bundle against which this parameter interface was checked. */
  readonly nativeSource?: string;
  /** Native scalar parameters accept bare names and SPICE engineering suffixes. */
  readonly acceptsSpiceScalars?: true;
  /** Known incompatible keywords on this wrapper, including other PDK spellings. */
  readonly unsupportedArguments?: readonly string[];
  /**
   * An older drawing of a device another binding of the same master now
   * draws: parts drawn this way keep working, and no new part is offered it
   * (#1832).
   */
  readonly legacy?: true;
  /**
   * The MOS primitive's path inside the wrapper, for operating-point
   * vectors. A plain SKY130 MOS wrapper holds one `m<masterName>`; the
   * high-voltage ones nest it or name it otherwise.
   */
  readonly nativeElement?: string;
  /** PSP uses an OSDI N instance and its own terminal-current output names. */
  readonly nativeMosModel?: "psp103";
  /**
   * The only sizes the process library models, for a device it models at a
   * few sizes rather than over a range (SKY130's 16 V pair). ngspice picks a
   * model by the W and L the X line gives (by total W, as the hosted profile
   * runs it; a PDK spinit with `ngbehavior=hsa` takes W per finger) and stops
   * with "could not find a valid modelname" at any other size (#1483).
   */
  readonly modelledSizes?: ReviewedModelledSizes;
  /**
   * Supported L range and narrowest W per finger, in metres. SKY130's model
   * bins stop ngspice outside these bounds (#1474, #1492). SG13G2 MOS
   * bounds describe the PSP fit. Device parameters carry the PCell bounds.
   */
  readonly sizeLimits?: {
    readonly length: readonly [shortest: number, longest: number];
    readonly widthPerFinger: number;
    readonly maximumWidthPerFinger?: number;
    readonly basis?: "model characterization";
  };
  /**
   * Parameters the X line always gives this device, ahead of the part's own
   * and in this order: a channel the device has only one of (#1486).
   */
  readonly fixedParameters?: readonly {
    readonly name: string;
    readonly value: string;
  }[];
}

/** A device's model bins, in metres as its library gives them. */
export interface ReviewedModelledSizes {
  readonly bins: readonly {
    readonly length: readonly [min: number, max: number];
    readonly width: readonly [min: number, max: number];
  }[];
  /** The bins for people, as a finding names them. */
  readonly description: string;
}

/** Which of a device's sizes: its W or its L. */
export type ReviewedSizeRole = "width" | "length";

const sizeParameter = (
  binding: ReviewedExternalDeviceBinding,
  role: ReviewedSizeRole,
) => binding.parameters.find((parameter) => parameter.displayRole === role);

/** A part's parameter of this name in any case, as the part spells it. */
const partEntry = (
  parameters: Readonly<Record<string, string>>,
  name: string,
): [name: string, value: string] | undefined =>
  Object.entries(parameters).find(
    ([key]) => key.toLowerCase() === name.toLowerCase(),
  );

/** Keyword override for one pinned Profile. Structural calls use the original name. */
export function profileCallAlias(
  parameter: ReviewedExternalParameterBinding,
  profileId: string | null,
) {
  const alias = parameter.profileCall;
  return alias?.profileId === profileId ? alias : undefined;
}

/** A preset must not add another spelling for an authored wrapper argument. */
export function hasReviewedParameter(
  parameter: ReviewedExternalParameterBinding,
  values: Readonly<Record<string, string>>,
): boolean {
  return (
    partEntry(values, parameter.name) !== undefined ||
    (parameter.profileCall !== undefined &&
      partEntry(values, parameter.profileCall.name) !== undefined)
  );
}

/** One of a part's sizes, as a reviewed device takes it. */
export interface ReviewedSize {
  /** The part's value, or the device's default when the part has none. */
  readonly text: string;
  /** In metres; undefined when an expression or unreadable text gives it. */
  readonly metres?: number;
}

/**
 * The W and L a part's parameters give a reviewed device. A missing one is
 * the device's default, as its wrapper takes it; undefined when the device
 * has no such size.
 */
export function reviewedSize(
  binding: ReviewedExternalDeviceBinding,
  parameters: Readonly<Record<string, string>>,
): {
  readonly width: ReviewedSize | undefined;
  readonly length: ReviewedSize | undefined;
} {
  const read = (role: ReviewedSizeRole): ReviewedSize | undefined => {
    const parameter = sizeParameter(binding, role);
    if (!parameter) return undefined;
    const nativeDefault = parameter.targetDefaultValue;
    const text =
      partEntry(parameters, parameter.name)?.[1] ??
      (nativeDefault !== undefined && parameter.targetUnit === "micrometre"
        ? sky130MicrometresToProjectLength(nativeDefault)
        : (nativeDefault ?? parameter.defaultValue));
    if (text === undefined) return undefined;
    if (parameterExpressionBody(text) !== undefined) return { text };
    try {
      return { text, metres: parseSpiceNumber(text) };
    } catch {
      return { text };
    }
  };
  return { width: read("width"), length: read("length") };
}

/**
 * Whether a device's library has a model at the W and L a part's parameters
 * give it. Undefined when that cannot be said: the device declares no
 * modelled sizes, or an expression leaves it open.
 */
export function reviewedSizeModelled(
  binding: ReviewedExternalDeviceBinding,
  parameters: Readonly<Record<string, string>>,
): boolean | undefined {
  const sizes = binding.modelledSizes;
  if (!sizes) return undefined;
  const size = reviewedSize(binding, parameters);
  const width = size.width?.metres;
  const length = size.length?.metres;
  // ngspice 46 (inpgmod.c) takes a value inside a bin or within 1e-9 m of
  // either edge. An unknown value fits any bin.
  const inside = (
    value: number | undefined,
    [low, high]: readonly [number, number],
  ) =>
    value === undefined ||
    Math.abs(value - low) < 1e-9 ||
    Math.abs(value - high) < 1e-9 ||
    (low < value && value < high);
  if (
    !sizes.bins.some(
      (bin) => inside(length, bin.length) && inside(width, bin.width),
    )
  )
    return false;
  return width === undefined || length === undefined ? undefined : true;
}

/**
 * What gives a part a size its device has a model for, when its own is none.
 * One of its W and L, the first that is enough, becomes the device's own
 * value; both do when neither alone is enough. W goes before L, and a size in
 * `kept` (one an edit just set) after the other. An expression never changes.
 * Written under the part's own parameter names. Empty when the part's size is
 * modelled or open.
 */
export function reviewedModelledSizeChanges(
  binding: ReviewedExternalDeviceBinding,
  parameters: Readonly<Record<string, string>>,
  kept: readonly ReviewedSizeRole[] = [],
): Record<string, string> {
  if (reviewedSizeModelled(binding, parameters) !== false) return {};
  const size = reviewedSize(binding, parameters);
  const change = (role: ReviewedSizeRole): [string, string] | [] => {
    const parameter = sizeParameter(binding, role);
    if (
      parameter?.defaultValue === undefined ||
      size[role]?.metres === undefined
    )
      return [];
    const name = partEntry(parameters, parameter.name)?.[0];
    return name === undefined ? [] : [name, parameter.defaultValue];
  };
  const roles = (["width", "length"] as const).toSorted(
    (left, right) => Number(kept.includes(left)) - Number(kept.includes(right)),
  );
  const candidates = [
    ...roles.map((role) => [change(role)]),
    roles.map(change),
  ].map((entries) =>
    Object.fromEntries(entries.filter((entry) => entry.length === 2)),
  );
  const fits = (changes: Record<string, string>) =>
    Object.keys(changes).length > 0 &&
    reviewedSizeModelled(binding, { ...parameters, ...changes }) !== false;
  return candidates.find(fits) ?? candidates.at(-1)!;
}

/**
 * A micrometre-geometry size past this (1 mm) is almost always a unit slip,
 * such as SKY130's 0.15 kept without its unit and read as 0.15 m (#1474).
 */
const REVIEWED_SIZE_SLIP_LIMIT = 1e-3;

/** One of a part's sizes that its device cannot have (#1474). */
export interface ReviewedSizeOutOfRange {
  readonly role: ReviewedSizeRole;
  /** The part's parameter, as it spells the name, or the device's. */
  readonly parameter: string;
  /** The part's value, or the device's default when the part has none. */
  readonly text: string;
  /** The whole size in metres: L, or W over all fingers. */
  readonly metres: number;
  /** The fingers W is shared among; 1 for L and for a device without them. */
  readonly fingers: number;
  /**
   * `minimum` or `maximum`: outside the device's
   * {@link ReviewedExternalDeviceBinding.sizeLimits}. `slip`: over
   * {@link REVIEWED_SIZE_SLIP_LIMIT}, on a device whose library takes
   * micrometres.
   */
  readonly bound: "minimum" | "maximum" | "slip";
  /** The bound in metres, for L or for W per finger. */
  readonly limit: number;
}

/**
 * The fingers a reviewed device's W is shared among: 1 for a device without
 * a finger count, undefined when the count is no positive number.
 */
function reviewedFingerCount(
  binding: ReviewedExternalDeviceBinding,
  parameters: Readonly<Record<string, string>>,
): number | undefined {
  const fingerParameter = binding.parameters.find(
    (parameter) => parameter.displayRole === "finger-count",
  );
  if (!fingerParameter) return 1;
  const text =
    partEntry(parameters, fingerParameter.name)?.[1] ??
    fingerParameter.defaultValue;
  try {
    const count = text === undefined ? 1 : parseSpiceNumber(text);
    return count > 0 ? count : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The W and L of a part a reviewed device cannot have: an L, or a W per
 * finger, below the device's limits, an L above them, or either past 1 mm
 * where the library takes micrometres. W is compared per finger, as the PDK sizes a finger. A
 * size or finger count given by an expression is not checked, nor a device
 * modelled only at a few sizes, which REVIEWED_SIZE_UNMODELLED covers.
 */
export function reviewedSizeOutOfRange(
  binding: ReviewedExternalDeviceBinding,
  parameters: Readonly<Record<string, string>>,
): readonly ReviewedSizeOutOfRange[] {
  if (binding.modelledSizes) return [];
  const size = reviewedSize(binding, parameters);
  const fingers = reviewedFingerCount(binding, parameters);
  const found: ReviewedSizeOutOfRange[] = [];
  for (const role of ["width", "length"] as const) {
    const parameter = sizeParameter(binding, role);
    const metres = size[role]?.metres;
    const shared = role === "width" ? fingers : 1;
    if (!parameter || metres === undefined || shared === undefined) continue;
    const each = metres / shared;
    const limits = binding.sizeLimits;
    const minimum =
      role === "width" ? limits?.widthPerFinger : limits?.length[0];
    const maximum =
      role === "length" ? limits?.length[1] : limits?.maximumWidthPerFinger;
    // A relative margin keeps 0.84u over 2 fingers at 0.42 µm. A unit slip
    // is named as one before it is a size too long.
    const bound =
      minimum !== undefined && each < minimum * (1 - 1e-9)
        ? ({ bound: "minimum", limit: minimum } as const)
        : parameter.targetUnit === "micrometre" &&
            each > REVIEWED_SIZE_SLIP_LIMIT
          ? ({ bound: "slip", limit: REVIEWED_SIZE_SLIP_LIMIT } as const)
          : maximum !== undefined && each > maximum * (1 + 1e-9)
            ? ({ bound: "maximum", limit: maximum } as const)
            : undefined;
    if (bound)
      found.push({
        role,
        parameter: partEntry(parameters, parameter.name)?.[0] ?? parameter.name,
        text: size[role]!.text,
        metres,
        fingers: shared,
        ...bound,
      });
  }
  return found;
}

export const reviewedExternalDeviceBindings: readonly ReviewedExternalDeviceBinding[] =
  registerProcessDevices(PROCESS_PACKAGES, devicePackages);

type GateFunction =
  "inv" | "buf" | "nand" | "nor" | "and" | "or" | "xor" | "xnor";

/** The Library gate drawn for a cell function, by input count (#1450). */
const GATE_SYMBOLS: Readonly<
  Record<GateFunction, readonly (StandardCellGateSymbolId | undefined)[]>
> = {
  inv: [undefined, "inverter"],
  buf: [undefined, "buffer"],
  nand: [undefined, undefined, "nand-gate", "nand-gate-3", "nand-gate-4"],
  nor: [undefined, undefined, "nor-gate", "nor-gate-3", "nor-gate-4"],
  and: [undefined, undefined, "and-gate", "and-gate-3", "and-gate-4"],
  or: [undefined, undefined, "or-gate", "or-gate-3", "or-gate-4"],
  xor: [undefined, undefined, "xor-gate", "xor-gate-3", "xor-gate-4"],
  xnor: [undefined, undefined, "xnor-gate", "xnor-gate-3", "xnor-gate-4"],
};
const GATE_OF_SYMBOL = new Map<
  string,
  { readonly fn: GateFunction; readonly inputs: number }
>(
  Object.entries(GATE_SYMBOLS).flatMap(([fn, symbols]) =>
    symbols.flatMap((symbolId, inputs) =>
      symbolId ? [[symbolId, { fn: fn as GateFunction, inputs }] as const] : [],
    ),
  ),
);
/** Whether a symbol is one of the Library logic gates (#1450). */
export function isLibraryLogicGate(
  symbolId: string,
): symbolId is StandardCellGateSymbolId {
  return GATE_OF_SYMBOL.has(symbolId);
}
const GATE_INPUTS = ["A", "B", "C", "D"] as const;
const INVERTING: ReadonlySet<GateFunction> = new Set([
  "inv",
  "nand",
  "nor",
  "xnor",
]);

/** One cell pin and the gate pin or rail it stands for. */
type CellPin = readonly [
  targetName: string,
  pinName: string,
  supply?: "VDD" | "VSS",
];

interface GateCell {
  readonly masterName: string;
  readonly fn: GateFunction;
  readonly inputs: number;
}

/**
 * How one standard-cell library names and orders the cells of a Library
 * gate's function (#1450). A cell is read from its name alone, at any drive
 * strength or variant, so no cell list ships; the drive strength is the
 * library's to resolve. Each rule was checked against its library's full
 * SPICE netlist (reviewed-external.test.ts, with ICM_STD_CELL_SPICE).
 */
interface StandardCellRule {
  readonly libraryId: StandardCellLibraryId;
  /** The cell's function, inputs and canonical spelling; undefined when the name is not one of this library's gate cells. */
  readonly read: (name: string) => GateCell | undefined;
  /** The cell's public pins, in the library's order. */
  readonly pins: (fn: GateFunction, inputs: number) => readonly CellPin[];
  /**
   * The function's weakest common cell, offered as a suggestion. None for a
   * library of a retired process, read only so that gates a saved Project
   * bound to its cells keep exporting.
   */
  readonly example?: (fn: GateFunction, inputs: number) => string;
  /** The most inputs the library builds a function with; four where unlisted. */
  readonly maxInputs: Partial<Record<GateFunction, number>>;
  /** Every cell name of the library, gate cells or not. */
  readonly namespace: RegExp;
}

const builds = (rule: StandardCellRule, fn: GateFunction, inputs: number) =>
  inputs <= (rule.maxInputs[fn] ?? 4);

/**
 * Reads a cell name by a library's pattern: a one-input cell matches group
 * `inv` or `buf`, any other gate `fn` (spelled as `functions` names it) and
 * `inputs`.
 */
const readGateCell =
  (
    pattern: RegExp,
    canonical: (name: string) => string,
    functions: Readonly<Record<string, GateFunction>>,
  ) =>
  (name: string): GateCell | undefined => {
    const masterName = canonical(name);
    const groups = pattern.exec(masterName)?.groups;
    if (!groups) return undefined;
    if (groups.inv) return { masterName, fn: "inv", inputs: 1 };
    if (groups.buf) return { masterName, fn: "buf", inputs: 1 };
    const fn = functions[groups.fn!];
    return fn ? { masterName, fn, inputs: Number(groups.inputs) } : undefined;
  };
const LOWER_CASE_FUNCTIONS: Readonly<Record<string, GateFunction>> = {
  nand: "nand",
  nor: "nor",
  and: "and",
  or: "or",
  xor: "xor",
  xnor: "xnor",
};
const lowerCaseExample =
  (prefix: string) => (fn: GateFunction, inputs: number) =>
    `${prefix}${fn}${inputs > 1 ? inputs : ""}_1`;

const TSMC28_FUNCTIONS: Readonly<Record<string, GateFunction>> = {
  ND: "nand",
  NR: "nor",
  AN: "and",
  OR: "or",
  XOR: "xor",
  XNR: "xnor",
};
const STANDARD_CELL_RULES: readonly StandardCellRule[] = [
  {
    // sky130_fd_sc_hd__nand2_1: inputs A–D, VGND VNB VPB VPWR, then the
    // output. Clock, delay and probe buffers and inverters have the same pins.
    libraryId: "sky130_fd_sc_hd",
    read: readGateCell(
      /^sky130_fd_sc_hd__(?:(?<inv>inv|clkinv|clkinvlp|bufinv)|(?<buf>buf|bufbuf|clkbuf|clkdlybuf4s\d\d|dlygate4sd\d|dlymetal6s\ds|probec?_p)|(?<fn>nand|nor|and|or|xor|xnor)(?<inputs>[234]))_\d+$/u,
      (name) => name.toLowerCase(),
      LOWER_CASE_FUNCTIONS,
    ),
    pins: (fn, inputs) => [
      ...GATE_INPUTS.slice(0, inputs).map((pin): CellPin => [pin, pin]),
      ["VGND", "VSS", "VSS"],
      ["VNB", "VSS", "VSS"],
      ["VPB", "VDD", "VDD"],
      ["VPWR", "VDD", "VDD"],
      // Y when the function inverts, X otherwise, except that the library
      // names xnor3's output X.
      [INVERTING.has(fn) && !(fn === "xnor" && inputs === 3) ? "Y" : "X", "Y"],
    ],
    example: lowerCaseExample("sky130_fd_sc_hd__"),
    maxInputs: { xor: 3, xnor: 3 },
    namespace: /^sky130_fd_sc_hd__/iu,
  },
  {
    // sg13g2_nand2_1: the output first (Y inverting, X not), inputs A–D,
    // VDD VSS; the delay gates are buffers.
    libraryId: "sg13g2_stdcell",
    read: readGateCell(
      /^sg13g2_(?:(?<inv>inv)|(?<buf>buf|dlygate4sd\d)|(?<fn>nand|nor|and|or|xor|xnor)(?<inputs>[234]))_\d+$/u,
      (name) => name.toLowerCase(),
      LOWER_CASE_FUNCTIONS,
    ),
    pins: (fn, inputs) => [
      [INVERTING.has(fn) ? "Y" : "X", "Y"],
      ...GATE_INPUTS.slice(0, inputs).map((pin): CellPin => [pin, pin]),
      ["VDD", "VDD", "VDD"],
      ["VSS", "VSS", "VSS"],
    ],
    example: lowerCaseExample("sg13g2_"),
    maxInputs: { xor: 2, xnor: 2 },
    namespace: /^sg13g2_/iu,
  },
  {
    // TSMC 28 HPC+ 12-track, retired with its process (not an open one):
    // ND2D1BWP12T30P140[LVT]: [CK]<function><inputs>[X|OPT…]D<drive>; the
    // clock (CK, DCCK), delay (DEL), ECO (G…MCO) and level-shifting (LVLHL)
    // buffers and inverters too. Input I or A1–A4, output ZN inverting and Z
    // not, then VDD VSS.
    libraryId: "tcbn28hpcplusbwp12t30p140",
    read: readGateCell(
      /^(?:(?<inv>INV|CKN|DCCKN|GINVMCO)|(?<buf>BUFFX?|CKB|DCCKB|DEL\d{3}|GBUFFMCO|LVLHL)|(?:CK)?(?<fn>ND|NR|AN|OR|XOR|XNR)(?<inputs>[234])(?:X|OPT[A-Z]*)?)D\d+(?:P\d+)?BWP12T30P140(?:LVT)?$/u,
      (name) => name.toUpperCase(),
      TSMC28_FUNCTIONS,
    ),
    pins: (fn, inputs) => [
      ...(inputs === 1
        ? [["I", "A"] as const]
        : GATE_INPUTS.slice(0, inputs).map((pin, index): CellPin => [
            `A${index + 1}`,
            pin,
          ])),
      [INVERTING.has(fn) ? "ZN" : "Z", "Y"],
      ["VDD", "VDD", "VDD"],
      ["VSS", "VSS", "VSS"],
    ],
    maxInputs: {},
    namespace: /BWP12T30P140(?:LVT)?$/iu,
  },
];

/**
 * The standard-cell library a cell name belongs to, any cell of it, gate or
 * not (#1596): for telling a cell no Library gate takes from an unknown name.
 */
export function standardCellLibraryOfName(
  name: string,
): StandardCellLibraryId | undefined {
  return STANDARD_CELL_RULES.find((rule) => rule.namespace.test(name))
    ?.libraryId;
}

/** A standard cell's binding id: this prefix and the cell's name. */
const STANDARD_CELL_ID_PREFIX = "std-cell-";
/** Cells read so far, reused while they last; cleared at 256 entries, since any drive number reads. */
const standardCellBindings = new Map<string, ReviewedExternalDeviceBinding>();

/**
 * A standard cell of a Library gate's function (#1450), read from its name,
 * whichever gate that is: the gate keeps its pins, and its VDD/VSS property
 * terminals feed each domain's rails. Only a gate's own model choice asks for
 * any cell; elsewhere a cell is reviewed only behind its gate (see
 * {@link reviewedExternalBindingForMaster}).
 */
export function standardCellBindingForMaster(
  name: string,
): ReviewedExternalDeviceBinding | undefined {
  const key = name.toLowerCase();
  const known = standardCellBindings.get(key);
  if (known) return known;
  for (const rule of STANDARD_CELL_RULES) {
    const cell = rule.read(name);
    const symbolId =
      cell && builds(rule, cell.fn, cell.inputs)
        ? GATE_SYMBOLS[cell.fn][cell.inputs]
        : undefined;
    if (!cell || !symbolId) continue;
    const binding: ReviewedExternalDeviceBinding = {
      id: `${STANDARD_CELL_ID_PREFIX}${cell.masterName}`,
      libraryId: rule.libraryId,
      masterName: cell.masterName,
      invocationKind: "external-subcircuit",
      symbolId,
      deviceClass: "logic",
      terminals: rule
        .pins(cell.fn, cell.inputs)
        .map(
          ([targetName, pinName, supply]): ReviewedExternalTerminalBinding =>
            supply
              ? { targetName, pinName, interaction: "property", supply }
              : { targetName, pinName, interaction: "canvas" },
        ),
      parameters: [],
    };
    if (standardCellBindings.size >= 256) standardCellBindings.clear();
    standardCellBindings.set(key, binding);
    return binding;
  }
  return undefined;
}

const reviewedById = new Map(
  reviewedExternalDeviceBindings.map((binding) => [
    binding.id as string,
    binding,
  ]),
);

/** Each master's bindings, the one new parts are drawn with first. */
const reviewedByMaster = new Map<string, ReviewedExternalDeviceBinding[]>();
for (const binding of reviewedExternalDeviceBindings) {
  const master = binding.masterName.toLowerCase();
  reviewedByMaster.set(master, [
    ...(reviewedByMaster.get(master) ?? []),
    binding,
  ]);
}

/**
 * The reviewed device of a master name. `symbolId` is the symbol the part is
 * drawn with: a device drawn two ways answers for that drawing (#1832), and a
 * standard cell is reviewed only behind the Library gate of its function
 * (#1450). Without it, as when importing a netlist or drawing a definition's
 * block, a device is the way new parts draw it, and a cell is an ordinary
 * external subcircuit.
 */
export function reviewedExternalBindingForMaster(
  masterName: string,
  symbolId?: string,
): ReviewedExternalDeviceBinding | undefined {
  const devices = reviewedByMaster.get(masterName.toLowerCase());
  const device =
    devices?.find((binding) => binding.symbolId === symbolId) ?? devices?.[0];
  if (device || !symbolId || !GATE_OF_SYMBOL.has(symbolId)) return device;
  const cell = standardCellBindingForMaster(masterName);
  return cell?.symbolId === symbolId ? cell : undefined;
}

/** The binding a netlisted Instance recorded, standard cells included. */
export function reviewedExternalBindingById(
  id: string | undefined,
): ReviewedExternalDeviceBinding | undefined {
  if (!id) return undefined;
  return (
    reviewedById.get(id) ??
    (id.startsWith(STANDARD_CELL_ID_PREFIX)
      ? standardCellBindingForMaster(id.slice(STANDARD_CELL_ID_PREFIX.length))
      : undefined)
  );
}

export function reviewedExternalBindingForTerminalCount(
  masterName: string,
  terminalCount: number,
  invocationKind: ReviewedExternalDeviceBinding["invocationKind"] = "external-subcircuit",
): ReviewedExternalDeviceBinding | undefined {
  const binding = reviewedExternalBindingForMaster(masterName);
  return binding?.invocationKind === invocationKind &&
    binding.terminals.length === terminalCount
    ? binding
    : undefined;
}

/**
 * Exact master and exact public terminal order are both required; `symbolId`
 * as in {@link reviewedExternalBindingForMaster}.
 */
export function resolveReviewedExternalBinding(
  masterName: string,
  terminalNames: readonly string[],
  symbolId?: string,
): ReviewedExternalDeviceBinding | undefined {
  const binding = reviewedExternalBindingForMaster(masterName, symbolId);
  return binding &&
    binding.terminals.length === terminalNames.length &&
    binding.terminals.every(
      (terminal, index) =>
        terminal.targetName.toLowerCase() ===
        terminalNames[index]?.toLowerCase(),
    )
    ? binding
    : undefined;
}

/** A reviewed interface applies to its artwork and library body. Applied
 * native source owns its own interface, and appearance does not select a body. */
export function reviewedExternalDefinitionBinding(
  definition: ExternalSubcircuitDefinition | undefined,
  symbolId?: string,
): ReviewedExternalDeviceBinding | undefined {
  if (!definition || definition.implementation) return undefined;
  const binding = resolveReviewedExternalBinding(
    definition.name,
    definition.terminals.map((terminal) => terminal.name),
    symbolId,
  );
  const kind = externalInvocationKind(definition);
  return binding?.invocationKind === kind &&
    (!definition.nativeDeviceClass ||
      definition.nativeDeviceClass === binding.deviceClass) &&
    (symbolId === undefined ||
      reviewedExternalBindingSupportsSymbol(binding, symbolId))
    ? binding
    : undefined;
}

/**
 * Whether a definition declares a reviewed library interface, a PDK device or
 * a standard cell (#1450) in its exact pin order, whichever symbol draws it:
 * the library supplies its body, so the Project need not.
 */
export function resolveReviewedLibraryInterface(
  masterName: string,
  terminalNames: readonly string[],
  invocationKind: ReviewedExternalDeviceBinding["invocationKind"] = "external-subcircuit",
): ReviewedExternalDeviceBinding | undefined {
  const binding = resolveReviewedExternalBinding(
    masterName,
    terminalNames,
    standardCellBindingForMaster(masterName)?.symbolId,
  );
  return binding?.invocationKind === invocationKind ? binding : undefined;
}

/**
 * The process each reviewed library belongs to: a PDK's standard cells ride
 * with its primitives. A retired process's library belongs to Custom.
 */
export const LIBRARY_PROCESS: Readonly<
  Record<ReviewedExternalDeviceBinding["libraryId"], string>
> = Object.fromEntries([
  ...PROCESS_PACKAGES.flatMap((p) =>
    [p.libraryId, ...p.cells].map((id) => [id, p.id] as const),
  ),
  ["tcbn28hpcplusbwp12t30p140", "custom"],
]) as Record<ReviewedExternalDeviceBinding["libraryId"], string>;

/** Reviewed masters a part may take, from one PDK's libraries or all of them. */
export function reviewedExternalModelSuggestions(
  symbolId: string,
  libraryId?: ReviewedExternalDeviceBinding["libraryId"],
  libraries?: readonly {
    readonly cells: string;
    readonly masters?: readonly string[] | undefined;
  }[],
): readonly string[] {
  const sameProcess = (id: ReviewedExternalDeviceBinding["libraryId"]) =>
    !libraryId || LIBRARY_PROCESS[id] === LIBRARY_PROCESS[libraryId];
  // Prefer advertised qualified masters; offline export offers the weakest
  // example. Other strengths can still be authored through the model name.
  const gate = GATE_OF_SYMBOL.get(symbolId);
  if (gate)
    return STANDARD_CELL_RULES.flatMap((rule) => {
      if (
        !rule.example ||
        !sameProcess(rule.libraryId) ||
        !builds(rule, gate.fn, gate.inputs)
      )
        return [];
      const inventories = libraries?.filter(
        (library) => library.cells === rule.libraryId && library.masters,
      );
      if (!inventories?.length) return [rule.example(gate.fn, gate.inputs)];
      return [
        ...new Set(inventories.flatMap((library) => library.masters ?? [])),
      ].filter(
        (master) => standardCellBindingForMaster(master)?.symbolId === symbolId,
      );
    });
  return reviewedExternalDeviceBindings
    .filter(
      (binding) =>
        binding.symbolId === symbolId &&
        !binding.legacy &&
        sameProcess(binding.libraryId),
    )
    .map((binding) => binding.masterName);
}

/**
 * Whether a part drawn with this symbol may take the reviewed device: a
 * binding of its master for that symbol does. The binding's terminals name
 * its symbol's pins, so on any other drawing they are pins the part does not
 * have, and it can be neither wired nor exported; resolve the master with the
 * drawn symbol for the terminals that part has.
 */
export function reviewedExternalBindingSupportsSymbol(
  binding: ReviewedExternalDeviceBinding,
  symbolId: string,
): boolean {
  return (
    binding.symbolId === symbolId ||
    (reviewedByMaster
      .get(binding.masterName.toLowerCase())
      ?.some((each) => each.symbolId === symbolId) ??
      false)
  );
}

export interface ReviewedParameterIssue {
  readonly code: string;
  readonly parameter: string;
  readonly message: string;
}

/** Shared literal model-parameter findings for Properties and design/simulation export. */
export function reviewedParameterIssues(
  binding: ReviewedExternalDeviceBinding,
  parameters: Readonly<Record<string, string>>,
  reference: string,
): readonly ReviewedParameterIssue[] {
  const widthRole = binding.parameters.some(
    (p) => p.displayRole === "finger-count",
  )
    ? "width per finger"
    : "width";
  const issues: ReviewedParameterIssue[] = reviewedSizeOutOfRange(
    binding,
    parameters,
  ).map((found) => ({
    code: "REVIEWED_SIZE_OUT_OF_RANGE",
    parameter: found.parameter,
    message:
      binding.sizeLimits?.basis === "model characterization"
        ? `${reference} has ${found.role === "width" ? `W/ng = ${micrometres(found.metres / found.fingers)} (${found.text} over ${found.fingers} fingers)` : `L = ${found.text}`}, outside the characterized ${found.bound} of ${micrometres(found.limit)} for ${binding.masterName}.`
        : !binding.parameters.some((p) => p.targetUnit === "micrometre")
          ? `${reference} has ${found.parameter} ${found.text}, outside the supported ${found.bound} ${found.role === "width" ? widthRole : "length"} of ${micrometres(found.limit)} for ${binding.masterName}. Adjust the dimension or restore the model defaults.`
          : sizeOutOfRangeMessage(reference, binding.masterName, found),
  }));
  const geometries = binding.geometryAlternatives ?? [];
  const selected = geometries.flatMap((group) => {
    const supplied = group.names.filter((name) =>
      partEntry(parameters, name)?.[1]?.trim(),
    );
    return supplied[0] ? [{ group, supplied, first: supplied[0] }] : [];
  });
  for (const { group, supplied, first } of selected) {
    if (
      selected.length > 1 ||
      (group.allRequired && supplied.length !== group.names.length)
    )
      issues.push({
        code: "REVIEWED_GEOMETRY_ARGUMENTS",
        parameter: first,
        message: `${reference} (${binding.masterName}) must supply a single geometry: ${geometries.map(({ names, allRequired }) => names.join(allRequired ? " and " : " / ")).join(" or ")}.`,
      });
  }
  for (const parameter of binding.parameters) {
    const limits = parameter.numericLimits;
    if (!limits) continue;
    const previous = issues.findIndex(
      (issue) => issue.parameter.toLowerCase() === parameter.name.toLowerCase(),
    );
    if (previous >= 0 && !limits.minimumSource && !limits.maximumSource)
      continue;
    const entry = partEntry(parameters, parameter.name);
    const text =
      entry?.[1] ||
      (limits.widthClearance
        ? parameter.targetDefaultValue
        : parameter.defaultValue);
    if (!text) continue;
    let value: number;
    try {
      value = parseSpiceNumber(text);
    } catch {
      continue;
    }
    // Literal limits apply to the declared input. The model's W/ng range
    // was checked separately by reviewedSizeOutOfRange.
    const shown = (bound: number) =>
      parameter.unitHint === "m" ? micrometres(bound) : String(bound);
    let required: string | undefined;
    let layoutOnly = false;
    if (limits.integer && !Number.isInteger(value)) required = "an integer";
    else if (
      limits.minimum !== undefined &&
      (limits.exclusiveMinimum
        ? value <= limits.minimum
        : value < limits.minimum * (1 - 1e-9))
    )
      required = limits.minimumSource
        ? `${limits.minimumSource} input minimum ${Number((limits.minimum / 1e-9).toPrecision(6))} nm`
        : `${limits.exclusiveMinimum ? "greater than" : "at least"} ${shown(limits.minimum)}`;
    else if (
      limits.maximum !== undefined &&
      value > limits.maximum * (1 + 1e-9)
    ) {
      layoutOnly = limits.maximumSource === "PCell";
      required = `${layoutOnly ? "PCell table maximum " : "at most "}${shown(limits.maximum)}`;
    }
    if (!required && limits.widthClearance) {
      const width = reviewedSize(binding, parameters).width?.metres;
      if (
        width !== undefined &&
        value + limits.widthClearance > width * (1 + 1e-9)
      )
        required = `at most W − ${shown(limits.widthClearance)}`;
    }
    if (required) {
      const label =
        limits.maximumSource === "PCell" && parameter.displayRole === "width"
          ? "total W"
          : parameter.name;
      const message =
        limits.minimumSource || limits.maximumSource
          ? `${reference} has ${label} ${text}. The ${binding.masterName} limit is ${required}.`
          : `${reference} has ${label} ${text}, outside the supported range (${required}) for ${binding.masterName}. Adjust the value or restore the model defaults.`;
      const sizeFinding = issues[previous];
      if (sizeFinding)
        issues[previous] = {
          ...sizeFinding,
          message: `${sizeFinding.message} ${message}`,
        };
      else
        issues.push({
          code: layoutOnly
            ? "REVIEWED_PCELL_GUIDANCE"
            : "REVIEWED_PARAMETER_OUT_OF_RANGE",
          parameter: entry?.[0] ?? parameter.name,
          message,
        });
    }
  }
  return issues;
}
const micrometres = (metres: number) =>
  `${Number((metres / 1e-6).toPrecision(6))} µm`;

function sizeOutOfRangeMessage(
  reference: string,
  master: string,
  found: ReviewedSizeOutOfRange,
): string {
  const label = found.role === "width" ? "W" : "L";
  if (found.bound === "slip") {
    const text = found.text.trim();
    const bare = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/iu.test(text);
    return `${reference} has ${label} ${text}, which is ${found.fingers > 1 ? `${micrometres(found.metres / found.fingers)} per finger` : micrometres(found.metres)}: over ${found.limit / 1e-3} mm, larger than ${master} is made, so its unit is likely missing or wrong.${bare ? ` A size without a unit is in metres; write ${text}u if you mean ${text} µm.` : ""}`;
  }
  const size =
    found.fingers === 1
      ? micrometres(found.metres)
      : `${micrometres(found.metres)} over ${found.fingers} fingers, ${micrometres(found.metres / found.fingers)} each`;
  if (found.bound === "maximum")
    return `${reference} has ${label} ${size}, above the ${micrometres(found.limit)} longest length ${master} runs at on Production's simulator, so a simulation stops at this line.`;
  return `${reference} has ${label} ${size}, below the ${micrometres(found.limit)} minimum ${found.role === "width" ? "width per finger" : "length"} of ${master}. Its PDK has no model that ${found.role === "width" ? "narrow" : "short"}, so a simulation stops at this line.`;
}

/** The reviewed wrapper and width (µm) a fixed-width SKY130 poly name denotes. */
export function sky130FixedPoly(masterName: string, terminalCount: number) {
  const match =
    /^(sky130_fd_pr__res_x?high_po)_(0p35|0p69|1p41|2p85|5p73)$/u.exec(
      masterName.toLowerCase(),
    );
  if (!match) return;
  const binding = reviewedExternalBindingForTerminalCount(
    match[1]!,
    terminalCount,
  );
  if (binding) return { binding, width: match[2]!.replace("p", ".") };
}

/** Check literal X arguments in native micrometres before execution. */
export function sky130ChannelConflict(
  binding: ReviewedExternalDeviceBinding,
  args: readonly { name: string; rawText: string }[],
): string | undefined {
  if (
    !/^sky130_fd_pr__(?:nfet_(?:03v3|05v0)_nvt|nfet_20v0_[nz]vt|[np]fet_(?:20v0|g5v0d16v0))$/u.test(
      binding.masterName,
    )
  )
    return;
  const values = new Map<string, number>();
  for (const { name, rawText } of args) {
    const key = name.toLowerCase();
    if (values.has(key)) return "Repeated " + key;
    if (
      !/^(?:w|l|m|ad|as|pd|ps|nrd|nrs|nf)$/u.test(key) ||
      (key === "nf" && binding.fixedParameters)
    )
      return "Unsupported argument " + key;
    if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/iu.test(rawText))
      return "Expected a literal for " + key;
    const value = Number(rawText);
    if (
      !Number.isFinite(value) ||
      value < 0 ||
      (["nf", "m"].includes(key) && (!Number.isInteger(value) || value === 0))
    )
      return "Invalid " + key;
    values.set(key, value);
  }
  if (binding.fixedParameters) {
    for (const { name, value } of binding.fixedParameters) {
      if (values.get(name) !== Number(value))
        return "Requires fixed " + name + "=" + value;
    }
    return;
  }
  const w = values.get("w"),
    l = values.get("l");
  if (w === undefined || l === undefined)
    return "Specify both W and L in micrometres";
  if (binding.modelledSizes) {
    if (!reviewedSizeModelled(binding, { w: w + "u", l: l + "u" }))
      return "Requires " + binding.modelledSizes.description;
  } else {
    // Both native NVT model tables end at W=101 µm.
    if (
      w > 101 ||
      reviewedSizeOutOfRange(binding, {
        w: w + "u",
        l: l + "u",
        nf: String(values.get("nf") ?? 1),
      }).length
    )
      return "Outside the supported W/L range";
  }
}
