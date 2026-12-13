import type { ExternalSubcircuitDefinition } from "@icm/model";
import type { DeviceParameterDefinition } from "./contract.js";
import {
  mosJunctionParameters,
  sky130JunctionParameters,
} from "./mos-junction-parameters.js";
import { parameterExpressionBody } from "./parameter-expression.js";
import {
  parseSpiceNumber,
  projectLengthToSky130Micrometres,
  sky130MicrometresToProjectLength,
} from "./geometry-units.js";
import { sg13g2Tap } from "./sg13g2-tap.js";

export type ReviewedExternalBindingId =
  | "sky130-nfet-01v8"
  | "sky130-pfet-01v8"
  | "sky130-nfet-01v8-lvt"
  | "sky130-pfet-01v8-lvt"
  | "sky130-nfet-03v3-nvt"
  | "sky130-nfet-05v0-nvt"
  | "sky130-nfet-g5v0d10v5"
  | "sky130-nfet-g5v0d16v0"
  | "sky130-nfet-20v0"
  | "sky130-nfet-20v0-nvt"
  | "sky130-nfet-20v0-zvt"
  | "sky130-pfet-01v8-hvt"
  | "sky130-special-nfet-01v8"
  | "sky130-special-pfet-01v8-hvt"
  | "sky130-pfet-g5v0d10v5"
  | "sky130-pfet-g5v0d16v0"
  | "sky130-pfet-20v0"
  | "sky130-res-generic-po"
  | "sky130-res-high-po"
  | "sky130-res-xhigh-po"
  | "sky130-cap-mim-m3-1"
  | "sky130-cap-mim-m3-2"
  | "sky130-cap-var-lvt"
  | "sky130-ind-03-90"
  | "sky130-ind-05-125"
  | "sky130-ind-05-220"
  | "sky130-ind-03-90-two-pin"
  | "sky130-ind-05-125-two-pin"
  | "sky130-ind-05-220-two-pin"
  | "sky130-pnp-05v5-w0p68l0p68"
  | "sky130-pnp-05v5-w3p40l3p40"
  | "sky130-npn-05v5-w1p00l1p00"
  | "sky130-diode-pw2nd-05v5"
  | "sky130-diode-pd2nw-05v5"
  | "sg13g2-lv-nmos"
  | "sg13g2-lv-pmos"
  | "sg13g2-hv-nmos"
  | "sg13g2-hv-pmos"
  | "sg13g2-npn13g2"
  | "sg13g2-npn13g2l"
  | "sg13g2-npn13g2v"
  | "sg13g2-pnpmpa"
  | "sg13g2-rsil"
  | "sg13g2-rppd"
  | "sg13g2-rhigh"
  | "sg13g2-ptap1"
  | "sg13g2-ntap1"
  | "sg13g2-cap-cmim"
  | "sg13g2-cap-rfcmim"
  | "sg13g2-svaricap-hv"
  | `std-cell-${string}`;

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
   * A standard cell's rail: with no Net chosen it takes the Cell's drawn
   * supply of that domain, or the conventional one, as the Library gate it
   * replaces does. VPWR and VPB both read the gate's VDD, VGND and VNB its VSS.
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
  readonly libraryId: "sky130_fd_pr" | "sg13g2_pr" | StandardCellLibraryId;
  readonly masterName: string;
  readonly invocationKind: "external-subcircuit";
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
    | StandardCellGateSymbolId;
  readonly deviceClass:
    "mos" | "resistor" | "capacitor" | "inductor" | "bjt" | "diode" | "logic";
  readonly terminals: readonly ReviewedExternalTerminalBinding[];
  readonly parameters: readonly ReviewedExternalParameterBinding[];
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

const geometry = (
  name: "w" | "l",
  label: "W" | "L",
  defaultValue: string,
  targetDefaultValue: string,
  spiceOrder: number,
): ReviewedExternalParameterBinding => ({
  name,
  label,
  required: true,
  editor: "text",
  unitHint: "m",
  placeholder: defaultValue,
  defaultValue,
  help: `${label === "W" ? "Width" : "Length"} stored canonically in metres`,
  displayRole: label === "W" ? "width" : "length",
  targetUnit: "micrometre",
  targetDefaultValue,
  spiceOrder,
});

const count = (
  name: "nf" | "m" | "mult" | "mf" | "vm",
  label: string,
  help: string,
  spiceOrder: number,
): ReviewedExternalParameterBinding => ({
  name,
  label,
  required: false,
  editor: "decimal",
  placeholder: "1",
  defaultValue: "1",
  help,
  displayRole: name === "nf" ? "finger-count" : "multiplier",
  targetDefaultValue: "1",
  spiceOrder,
});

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

const mosTerminals = (): readonly ReviewedExternalTerminalBinding[] =>
  ["D", "G", "S", "B"].map((name) => ({
    targetName: name,
    pinName: name,
    interaction: "canvas" as const,
  }));

const sky130MosBinding = (
  id: ReviewedExternalBindingId,
  masterName: string,
  symbolId: "nmos" | "pmos" | "ndmos" | "pdmos",
  width: string,
  length: string,
  sizes: Pick<
    ReviewedExternalDeviceBinding,
    "nativeElement" | "modelledSizes" | "sizeLimits"
  >,
): ReviewedExternalDeviceBinding => ({
  id,
  libraryId: "sky130_fd_pr",
  masterName,
  invocationKind: "external-subcircuit",
  symbolId,
  deviceClass: "mos",
  terminals: mosTerminals(),
  parameters: [
    // The continuous wrappers use W=L=1 µm except the separate 16 V pair.
    // The standard-cell-specific wrappers use their own dimensions.
    geometry(
      "w",
      "W",
      width,
      symbolId === "ndmos" ||
        symbolId === "pdmos" ||
        masterName.includes("__special_")
        ? projectLengthToSky130Micrometres(width)
        : "1",
      1,
    ),
    geometry(
      "l",
      "L",
      length,
      masterName.includes("__special_")
        ? projectLengthToSky130Micrometres(length)
        : symbolId === "ndmos" || symbolId === "pdmos"
          ? "0.7"
          : "1",
      0,
    ),
    count("nf", "NF", "Finger count", 2),
    count("m", "M", "ngspice X-line parallel multiplier", 3),
  ],
  ...sizes,
});

/**
 * The bins of SKY130's 16 V models (sky130_fd_pr__nfet_g5v0d16v0.pm3.spice
 * and sky130_fd_pr__pfet_g5v0d16v0.pm3.spice, open_pdks c6d73a35).
 */
const SKY130_NFET_16V_SIZES: ReviewedModelledSizes = {
  bins: [
    { length: [6.95e-7, 7.05e-7], width: [1.9995e-5, 2.00005e-5] },
    { length: [6.95e-7, 7.05e-7], width: [4.995e-6, 5.0005e-6] },
    { length: [6.95e-7, 7.05e-7], width: [4.995e-5, 6.0005e-5] },
    { length: [2.195e-6, 2.25e-6], width: [1.9995e-5, 2.0005e-5] },
    { length: [2.195e-6, 2.25e-6], width: [4.995e-6, 5.005e-6] },
  ],
  description: "W 5, 20 or 50–60 µm at L 0.7 µm, or W 5 or 20 µm at L 2.2 µm",
};
const SKY130_PFET_16V_SIZES: ReviewedModelledSizes = {
  bins: [
    { length: [6.55e-7, 6.65e-7], width: [4.99e-6, 5.01e-5] },
    { length: [2.15e-6, 2.17e-6], width: [4.99e-6, 5.01e-5] },
  ],
  description: "W 5–50 µm at L 0.66 or 2.16 µm",
};

/**
 * The sizes a SKY130 MOS device modelled over a range runs at on Production,
 * whose simulator loads the continuous SKY130 library: measured there by
 * bisection, one device at a time (signed-in POST /api/simulate, 2026-10-08,
 * #1492). The shortest L is the nominal one (each stops 1–2 nm below it).
 * Every device stops below W 0.42 µm per finger. The longest L is the last one
 * that ran: 20.2 µm (20.21 stops) for all but the NVT pair, nfet_03v3_nvt
 * 0.909 µm (0.9095 stops) and nfet_05v0_nvt 24.99 µm (25 stops on a BSIM4
 * parameter fatal). W showed no ceiling up to 500 µm. volare's binned models
 * differ: they run L to 100 µm, nfet_01v8 and pfet_01v8_hvt down to W
 * 0.36 µm, and the NVT pair at a few points only.
 */
const sky130Limits = (
  shortest: number,
  longest: number,
  widthPerFinger = 4.2e-7,
) => ({ sizeLimits: { length: [shortest, longest] as const, widthPerFinger } });

function sky130ContinuousMosBinding(
  id: ReviewedExternalBindingId,
  masterName: string,
  symbolId: "nmos" | "pmos",
  width = "1u",
  length = "150n",
): ReviewedExternalDeviceBinding {
  const mos = sky130MosBinding(
    id,
    masterName,
    symbolId,
    width,
    length,
    sky130Limits(parseSpiceNumber(length), 2.02e-5),
  );
  return {
    ...mos,
    nativeSource: "models_fet.spice",
    unsupportedArguments: ["ng"],
    acceptsSpiceScalars: true,
    parameters: [
      ...mos.parameters.map((p) =>
        p.targetUnit === "micrometre"
          ? {
              ...p,
              required: false,
              help:
                p.name === "w"
                  ? "Total width across nf fingers in metres"
                  : p.help,
            }
          : {
              ...p,
              editor: "text" as const,
              unitHint: "",
              numericLimits:
                p.name === "nf"
                  ? { minimum: 1, integer: true }
                  : { minimum: 0, exclusiveMinimum: true },
            },
      ),
      ...sky130JunctionParameters.map((p, index) => ({
        ...p,
        targetDefaultValue: "0",
        numericLimits: { minimum: 0 },
        spiceOrder: 4 + index,
      })),
      ...(["nrd", "nrs"] as const).map((name, index) => ({
        name,
        label: name.toUpperCase(),
        required: false,
        editor: "text" as const,
        displayRole: "none" as const,
        unitHint: "squares",
        placeholder: "Model default",
        help:
          (index ? "Source" : "Drain") +
          " diffusion squares. Omit for 0.14/W (total W in µm).",
        numericLimits: { minimum: 0 },
        targetDefaultValue: "{0.14/w}",
        spiceOrder: 8 + index,
      })),
    ],
  };
}

/**
 * The 20 V drain-extended wrappers have one channel each, so only the
 * parallel count is offered. volare's wrappers fix it inside and ignore the W
 * and L they are called with; the hosted continuous library's take them, and
 * stop at their own defaults (#1486). So the X line always gives the channel
 * the volare wrapper fixes, in plain micrometres.
 */
const sky130FixedMosBinding = (
  id: ReviewedExternalBindingId,
  masterName: string,
  symbolId: "ndmos" | "pdmos",
  channel: { readonly length: string; readonly width: string },
): ReviewedExternalDeviceBinding => ({
  id,
  libraryId: "sky130_fd_pr",
  masterName,
  invocationKind: "external-subcircuit",
  symbolId,
  deviceClass: "mos",
  terminals: mosTerminals(),
  parameters: [count("m", "M", "ngspice X-line parallel multiplier", 0)],
  fixedParameters: [
    { name: "l", value: channel.length },
    { name: "w", value: channel.width },
  ],
  nativeElement: "m1",
});

const sky130GenericPolyResistorBinding = (): ReviewedExternalDeviceBinding => ({
  id: "sky130-res-generic-po",
  nativeSource: "models_resistors.spice",
  libraryId: "sky130_fd_pr",
  masterName: "sky130_fd_pr__res_generic_po",
  invocationKind: "external-subcircuit",
  symbolId: "resistor",
  deviceClass: "resistor",
  terminals: [
    { targetName: "t1", nativeName: "r0", pinName: "1", interaction: "canvas" },
    { targetName: "t2", nativeName: "r1", pinName: "2", interaction: "canvas" },
  ],
  parameters: [
    geometry("w", "W", "1u", "1", 0),
    geometry("l", "L", "1u", "0", 1),
  ],
});

const positivePolyInput = { minimum: 0, exclusiveMinimum: true } as const;

const sky130ResistorBinding = (
  id: ReviewedExternalBindingId,
  masterName: string,
): ReviewedExternalDeviceBinding => ({
  id,
  libraryId: "sky130_fd_pr",
  masterName,
  invocationKind: "external-subcircuit",
  symbolId: "resistor",
  deviceClass: "resistor",
  nativeSource: "models_resistors.spice",
  acceptsSpiceScalars: true,
  terminals: [
    { targetName: "R0", pinName: "1", interaction: "canvas" },
    { targetName: "R1", pinName: "2", interaction: "canvas" },
    {
      targetName: "B",
      ...(id === "sky130-res-xhigh-po" ? { nativeName: "sub" } : {}),
      pinName: "B",
      interaction: "property",
      role: "substrate",
    },
  ],
  parameters: [
    {
      ...geometry("w", "W", "1u", "1", 0),
      required: false,
      numericLimits: positivePolyInput,
    },
    {
      ...geometry("l", "L", "5.5u", "1", 1),
      required: false,
      numericLimits: positivePolyInput,
    },
    {
      ...count(
        "mult",
        "MULT",
        "Parallel resistor count unless m overrides it",
        2,
      ),
      editor: "text",
      unitHint: "",
      numericLimits: positivePolyInput,
      alsoParallelM: true,
    },
  ],
});

const sky130MimCapBinding = (
  id: ReviewedExternalBindingId,
  masterName: string,
): ReviewedExternalDeviceBinding => ({
  id,
  libraryId: "sky130_fd_pr",
  masterName,
  invocationKind: "external-subcircuit",
  symbolId: "capacitor",
  deviceClass: "capacitor",
  nativeSource: "models_capacitors.spice",
  acceptsSpiceScalars: true,
  terminals: [
    { targetName: "C0", pinName: "1", interaction: "canvas" },
    { targetName: "C1", pinName: "2", interaction: "canvas" },
  ],
  parameters: [
    { ...geometry("w", "W", "5u", "1", 0), required: false },
    { ...geometry("l", "L", "5u", "1", 1), required: false },
    {
      ...count("mf", "MF", "Parallel capacitor count", 2),
      editor: "text",
      unitHint: "",
      alsoParallelM: true,
      profileCall: {
        profileId: "sky130-core-continuous-ngspice46-v1",
        name: "mult",
      },
    },
    // In a native continuous call mult alone scales mismatch, never capacitance.
    {
      name: "mult",
      label: "Mismatch count",
      unitHint: "",
      required: false,
      editor: "text",
      placeholder: "1",
      targetDefaultValue: "1",
      displayRole: "none",
      spiceOrder: 3,
      authoringVisibility: "compatibility",
      help: "Continuous wrapper mismatch count. Use m for parallel copies.",
    },
  ],
});

/**
 * The SKY130 varactor is drawn with the plain capacitor, whose pins 1 and 2
 * its C0 and C1 take. The Variable Capacitor is not a varactor: it stands for
 * any tunable capacitance (a switched MOM or MIM bank, MOS capacitors, or a
 * varactor), so it stays an ideal capacitor and is offered no reviewed model
 * (#1298).
 */
const sky130VaractorBinding = (): ReviewedExternalDeviceBinding => ({
  id: "sky130-cap-var-lvt",
  libraryId: "sky130_fd_pr",
  masterName: "sky130_fd_pr__cap_var_lvt",
  invocationKind: "external-subcircuit",
  symbolId: "capacitor",
  deviceClass: "capacitor",
  terminals: [
    { targetName: "C0", pinName: "1", interaction: "canvas" },
    { targetName: "C1", pinName: "2", interaction: "canvas" },
    {
      targetName: "B",
      pinName: "B",
      interaction: "property",
      role: "substrate",
    },
  ],
  parameters: [
    geometry("w", "W", "5u", "5", 0),
    geometry("l", "L", "500n", "0.5", 1),
    // The wrapper scales its capacitance and divides its resistance by vm
    // itself, so vm is the parallel count and no `m` goes with it (#2447).
    count("vm", "VM", "SKY130 varactor multiplicity", 2),
  ],
});

/**
 * A SKY130 inductor is drawn as the Centre-Tap Inductor: its ends A and B and
 * its tap CT are pins to wire, and its substrate is set in Properties
 * (#1832). A part drawn as the plain 2-pin inductor before then keeps its
 * device, with the tap set in Properties.
 */
const sky130InductorBindings = (
  id: "sky130-ind-03-90" | "sky130-ind-05-125" | "sky130-ind-05-220",
  masterName: string,
): readonly ReviewedExternalDeviceBinding[] => {
  const common = {
    libraryId: "sky130_fd_pr",
    masterName,
    invocationKind: "external-subcircuit",
    deviceClass: "inductor",
    parameters: [],
  } as const;
  const ends = [
    { targetName: "A", pinName: "1", interaction: "canvas" },
    { targetName: "B", pinName: "2", interaction: "canvas" },
  ] as const;
  const substrate = {
    targetName: "SUB",
    pinName: "SUB",
    interaction: "property",
    role: "substrate",
  } as const;
  return [
    {
      ...common,
      id,
      symbolId: "center-tap-inductor",
      terminals: [
        ...ends,
        { targetName: "CT", pinName: "3", interaction: "canvas" },
        substrate,
      ],
    },
    {
      ...common,
      id: `${id}-two-pin`,
      symbolId: "inductor",
      legacy: true,
      terminals: [
        ...ends,
        {
          targetName: "CT",
          pinName: "CT",
          interaction: "property",
          role: "floating",
        },
        substrate,
      ],
    },
  ];
};

const bjtCanvasTerminals = (): readonly ReviewedExternalTerminalBinding[] =>
  ["C", "B", "E"].map((name) => ({
    targetName: name,
    pinName: name,
    interaction: "canvas" as const,
  }));

const bjtMultiplier: ReviewedExternalParameterBinding = {
  ...count("m", "M", "ngspice X-line parallel multiplier", 0),
  unitHint: "",
  numericLimits: { minimum: 0, exclusiveMinimum: true },
};

/**
 * A SKY130 vertical PNP. Each size's wrapper exposes C/B/E only; its internal
 * Q card ties substrate to C. The collector is the p-substrate, so C carries
 * the substrate role and belongs on ground (#1314).
 */
const sky130VerticalPnpBinding = (
  id: ReviewedExternalBindingId,
  masterName: string,
): ReviewedExternalDeviceBinding => ({
  id,
  libraryId: "sky130_fd_pr",
  masterName,
  invocationKind: "external-subcircuit",
  symbolId: "pnp",
  nativeSource: "models_bjt.spice",
  acceptsSpiceScalars: true,
  deviceClass: "bjt",
  terminals: bjtCanvasTerminals().map((terminal) =>
    terminal.pinName === "C"
      ? { ...terminal, role: "substrate" as const }
      : terminal,
  ),
  // The emitter area is fixed inside; parallel devices are the X-line
  // multiplier, which ngspice 46 scales exactly (m=8 carries 8x the current
  // of m=1). A bandgap's 1:8 ratio is this count.
  parameters: [bjtMultiplier],
});

/**
 * A SKY130 junction diode. The continuous library defines each one as a
 * `.subckt <name> a c` wrapper around its D card (models_diodes.spice), not
 * as a model, so it is called on an X line; a D line naming it stops ngspice
 * with "could not find a valid modelname". The wrapper takes the junction's
 * area and perimeter as plain square micrometres and micrometres (the
 * library's `.option scale=1.0u`), so they pass through as written; its own
 * defaults are 1 and 1. `mult` is declared but never read inside, so
 * parallel copies are the X-line multiplier, which ngspice 46 applies
 * exactly.
 */
const sky130DiodeBinding = (
  id: ReviewedExternalBindingId,
  masterName: string,
): ReviewedExternalDeviceBinding => ({
  id,
  libraryId: "sky130_fd_pr",
  masterName,
  invocationKind: "external-subcircuit",
  symbolId: "diode",
  deviceClass: "diode",
  nativeSource: "models_diodes.spice",
  acceptsSpiceScalars: true,
  terminals: [
    { targetName: "a", pinName: "A", interaction: "canvas" },
    { targetName: "c", pinName: "K", interaction: "canvas" },
  ],
  parameters: [
    {
      name: "area",
      label: "Area",
      required: false,
      editor: "text",
      unitHint: "µm²",
      placeholder: "1",
      defaultValue: "1",
      help: "Junction area in square micrometres, as the SKY130 wrapper takes it",
      displayRole: "none",
      targetDefaultValue: "1",
      spiceOrder: 0,
      // Past 1 mm², or below 0.01 µm², is a unit slip: an area in m² such as 100p.
      numericLimits: { minimum: 0.01, maximum: 1e6 },
    },
    {
      name: "perim",
      label: "Perimeter",
      required: false,
      editor: "text",
      unitHint: "µm",
      placeholder: "1",
      defaultValue: "1",
      help: "Junction perimeter in micrometres, as the SKY130 wrapper takes it",
      displayRole: "none",
      targetDefaultValue: "1",
      spiceOrder: 1,
      numericLimits: { minimum: 0, maximum: 4e3 },
    },
    {
      ...count("m", "M", "ngspice X-line parallel multiplier", 2),
      editor: "text",
      unitHint: "",
      numericLimits: { minimum: 0, exclusiveMinimum: true },
    },
  ],
});

const bjtTerminalsWithSubstrate =
  (): readonly ReviewedExternalTerminalBinding[] => [
    ...bjtCanvasTerminals(),
    {
      targetName: "S",
      pinName: "S",
      interaction: "property",
      role: "substrate",
    },
  ];

/*
 * IHP SG13G2 at 5e6d592e. The ngspice wrappers take X calls and SI geometry.
 * A Canvas starting dimension can differ from the wrapper's omitted value.
 */
const sg13Length = (
  name: string,
  label: string,
  defaultValue: string,
  help: string,
  displayRole: "width" | "length" | "none",
  spiceOrder: number,
  unitHint = "m",
  targetDefaultValue = defaultValue,
): ReviewedExternalParameterBinding => ({
  name,
  label,
  required: true,
  editor: "text",
  unitHint,
  placeholder: defaultValue,
  defaultValue,
  help,
  displayRole,
  targetDefaultValue,
  spiceOrder,
  numericLimits: { minimum: 0, exclusiveMinimum: true },
});

const sg13Count = (
  name: string,
  label: string,
  help: string,
  spiceOrder: number,
  displayRole: "finger-count" | "multiplier" | "none" = "multiplier",
  defaultValue = "1",
): ReviewedExternalParameterBinding => ({
  name,
  label,
  required: false,
  editor: "text",
  unitHint: "",
  placeholder: defaultValue,
  defaultValue,
  help,
  displayRole,
  targetDefaultValue: defaultValue,
  spiceOrder,
  numericLimits: {
    minimum: name === "m" || name === "b" ? 0 : 1,
    ...(name === "m" ? { exclusiveMinimum: true } : { integer: true }),
    ...(name === "b"
      ? { maximum: 100 }
      : name === "ng"
        ? { maximum: 100, maximumSource: "PCell" as const }
        : name === "Nx"
          ? { maximum: 10 }
          : {}),
  },
});

const sg13Canvas = (
  names: readonly string[],
): ReviewedExternalTerminalBinding[] =>
  names.map((name) => ({
    targetName: name,
    pinName: name.toUpperCase(),
    interaction: "canvas" as const,
  }));

const sg13Substrate = (pinName: string): ReviewedExternalTerminalBinding => ({
  targetName: "bn",
  pinName,
  interaction: "property",
  role: "substrate",
});

// PSP103's W/L inputs and the drawing technology's W/L parameters use SI.
const sg13MosDimensionLimits = {
  minimum: 1e-9,
  minimumSource: "PSP103",
  maximum: 10e-6,
  maximumSource: "PCell",
} as const;

/** The PSP103 wrappers also take layout junction areas and perimeters. */
const sg13MosBinding = (
  id: ReviewedExternalBindingId,
  masterName: string,
  symbolId: "nmos" | "pmos",
  width: string,
  length: string,
): ReviewedExternalDeviceBinding => ({
  id,
  libraryId: "sg13g2_pr",
  nativeMosModel: "psp103",
  unsupportedArguments: ["nf", "nrd", "nrs"],
  acceptsSpiceScalars: true,
  nativeSource: masterName.startsWith("sg13_hv_")
    ? "models/sg13g2_moshv_mod.lib"
    : "models/sg13g2_moslv_mod.lib",
  nativeElement: `n${masterName}`,
  // sg13g2_mos{lv,hv}_parm.lib gives the PSP geometry range. PSP103
  // scales with W_i = W / NF; the PCell draws a finger at w / ng.
  sizeLimits: {
    length: [parseSpiceNumber(length), 10e-6],
    widthPerFinger: parseSpiceNumber(width),
    maximumWidthPerFinger: 10e-6,
    basis: "model characterization",
  },
  masterName,
  invocationKind: "external-subcircuit",
  symbolId,
  deviceClass: "mos",
  terminals: sg13Canvas(["d", "g", "s", "b"]),
  parameters: [
    {
      ...sg13Length(
        "w",
        "W",
        width,
        "Total width across ng gate fingers in metres",
        "width",
        0,
      ),
      targetDefaultValue: "0.35u",
      numericLimits: sg13MosDimensionLimits,
      required: false,
    },
    {
      ...sg13Length("l", "L", length, "Length in metres", "length", 1),
      targetDefaultValue: symbolId === "nmos" ? "0.34u" : "0.28u",
      numericLimits: sg13MosDimensionLimits,
      required: false,
    },
    sg13Count("ng", "NG", "Gate finger count", 2, "finger-count"),
    sg13Count("m", "M", "Parallel device count", 3),
    ...mosJunctionParameters.map((parameter, index) => ({
      ...parameter,
      numericLimits: { minimum: 0 },
      targetDefaultValue: "0",
      spiceOrder: 4 + index,
    })),
  ],
});

/** SiGe HBT emitter presets use the mask dimensions in the native model headers. */
const sg13NpnBinding = (
  id: ReviewedExternalBindingId,
  masterName: string,
  {
    emitterLength,
    emitterWidth,
    maxLength,
    maxCount,
    nativeLength,
  }: {
    emitterLength: string;
    emitterWidth: string;
    maxLength: string;
    maxCount: number;
    nativeLength: string;
  },
): ReviewedExternalDeviceBinding => ({
  id,
  libraryId: "sg13g2_pr",
  masterName,
  invocationKind: "external-subcircuit",
  symbolId: "npn",
  nativeSource: "models/sg13g2_hbt_mod.lib",
  acceptsSpiceScalars: true,
  deviceClass: "bjt",
  terminals: [...sg13Canvas(["c", "b", "e"]), sg13Substrate("S")],
  parameters: [
    {
      ...sg13Length(
        "le",
        "LE",
        emitterLength,
        "Emitter mask length in metres",
        "none",
        0,
        "m",
        nativeLength,
      ),
      required: false,
      numericLimits: {
        minimum: parseSpiceNumber(emitterLength),
        maximum: parseSpiceNumber(maxLength),
      },
    },
    {
      ...sg13Length(
        "we",
        "WE",
        emitterWidth,
        "Emitter width in metres",
        "none",
        1,
        "m",
        "120n",
      ),
      required: false,
      // The wrapper scales with LE/Nx; its fixed-width model does not scale WE.
      numericLimits: {
        minimum: parseSpiceNumber(emitterWidth),
        maximum: parseSpiceNumber(emitterWidth),
      },
    },
    {
      ...sg13Count("Nx", "NX", `Emitter count, 1 to ${maxCount}`, 2),
      numericLimits: { integer: true, minimum: 1, maximum: maxCount },
    },
  ],
});

/** `.subckt rsil|rppd|rhigh 1 2 bn`: w l (b bends) m. */
const sg13ResistorBinding = (
  id: ReviewedExternalBindingId,
  masterName: string,
  length: string,
  bends: boolean,
): ReviewedExternalDeviceBinding => ({
  id,
  libraryId: "sg13g2_pr",
  masterName,
  invocationKind: "external-subcircuit",
  symbolId: "resistor",
  deviceClass: "resistor",
  nativeSource: "models/resistors_mod.lib",
  acceptsSpiceScalars: true,
  sizeLimits: {
    length: [parseSpiceNumber(length), 1e-3],
    widthPerFinger: 500e-9,
  },
  terminals: [
    { targetName: "1", pinName: "1", interaction: "canvas" },
    { targetName: "2", pinName: "2", interaction: "canvas" },
    sg13Substrate("B"),
  ],
  parameters: [
    {
      ...sg13Length("w", "W", "500n", "Width in metres", "width", 0),
      required: false,
      numericLimits: { maximum: 1e-3 },
    },
    {
      ...sg13Length("l", "L", length, "Length in metres", "length", 1),
      required: false,
    },
    ...(bends ? [sg13Count("b", "B", "Number of bends", 2, "none", "0")] : []),
    sg13Count("m", "M", "Parallel resistor count", 3),
  ],
});

/** `.subckt cap_cmim PLUS MINUS` and `cap_rfcmim PLUS MINUS bn`. */
const sg13MimBinding = (
  id: ReviewedExternalBindingId,
  masterName: string,
  side: string,
  feed?: string,
): ReviewedExternalDeviceBinding => ({
  id,
  libraryId: "sg13g2_pr",
  masterName,
  invocationKind: "external-subcircuit",
  symbolId: "capacitor",
  deviceClass: "capacitor",
  nativeSource: "models/capacitors_mod.lib",
  acceptsSpiceScalars: true,
  sizeLimits: {
    length: [feed ? 7e-6 : 1.14e-6, feed ? 75e-6 : 1e-3],
    ...(feed ? { maximumWidthPerFinger: 75e-6 } : {}),
    widthPerFinger: feed ? 7e-6 : 1.14e-6,
  },
  terminals: [
    { targetName: "PLUS", pinName: "1", interaction: "canvas" },
    { targetName: "MINUS", pinName: "2", interaction: "canvas" },
    ...(feed ? [sg13Substrate("B")] : []),
  ],
  parameters: [
    {
      ...sg13Length("w", "W", side, "Width in metres", "width", 0, "m", "7u"),
      required: false,
      numericLimits: { maximum: 1e-3 },
    },
    {
      ...sg13Length("l", "L", side, "Length in metres", "length", 1, "m", "7u"),
      required: false,
    },
    ...(feed
      ? [
          {
            ...sg13Length(
              "wfeed",
              "WFEED",
              feed,
              "Feed width in metres",
              "none",
              2,
              "m",
              "2u",
            ),
            required: false,
            numericLimits: {
              minimum: 1e-6,
              maximum: 30e-6,
              widthClearance: 1.2e-6,
            },
          },
        ]
      : []),
    sg13Count("m", "M", "Parallel capacitor count", 3),
  ],
});

/**
 * `.subckt sg13_hv_svaricap G1 W G2 bn`, the MOS varactor: drawn as the MOS
 * Varactor. The starting dimensions use the lower bounds in the native
 * model checks. The wrapper's omitted dimensions follow its .params row.
 */
const sg13VaricapBinding = (): ReviewedExternalDeviceBinding => ({
  id: "sg13g2-svaricap-hv",
  libraryId: "sg13g2_pr",
  masterName: "sg13_hv_svaricap",
  invocationKind: "external-subcircuit",
  symbolId: "mos-varactor",
  deviceClass: "capacitor",
  sizeLimits: { length: [300e-9, 800e-9], widthPerFinger: 3.74e-6 },
  terminals: [
    ...["G1", "W", "G2"].map((name) => ({
      targetName: name,
      pinName: name,
      interaction: "canvas" as const,
    })),
    sg13Substrate("B"),
  ],
  parameters: [
    {
      ...sg13Length(
        "w",
        "W",
        "3.74u",
        "Width in metres",
        "width",
        0,
        "m",
        "3u",
      ),
      numericLimits: { maximum: 9.74e-6 },
    },
    sg13Length("l", "L", "300n", "Length in metres", "length", 1, "m", "600n"),
    // Each of the Nx fingers is w wide, so W is not shared out among them
    // as a MOS's W is among its ng fingers.
    sg13Count("Nx", "NX", "Gate finger count, 1 to 10", 2, "none"),
    sg13Count("m", "M", "Parallel varactor count", 3),
  ],
});

export const reviewedExternalDeviceBindings: readonly ReviewedExternalDeviceBinding[] =
  [
    sky130ContinuousMosBinding(
      "sky130-nfet-01v8",
      "sky130_fd_pr__nfet_01v8",
      "nmos",
    ),
    sky130ContinuousMosBinding(
      "sky130-pfet-01v8",
      "sky130_fd_pr__pfet_01v8",
      "pmos",
    ),
    sky130ContinuousMosBinding(
      "sky130-nfet-01v8-lvt",
      "sky130_fd_pr__nfet_01v8_lvt",
      "nmos",
      "1.65u",
      "150n",
    ),
    sky130ContinuousMosBinding(
      "sky130-pfet-01v8-lvt",
      "sky130_fd_pr__pfet_01v8_lvt",
      "pmos",
      "3u",
      "350n",
    ),
    sky130MosBinding(
      "sky130-nfet-03v3-nvt",
      "sky130_fd_pr__nfet_03v3_nvt",
      "nmos",
      "1u",
      "500n",
      sky130Limits(5e-7, 9.09e-7),
    ),
    sky130MosBinding(
      "sky130-nfet-05v0-nvt",
      "sky130_fd_pr__nfet_05v0_nvt",
      "nmos",
      "1u",
      "900n",
      sky130Limits(9e-7, 2.499e-5),
    ),
    sky130ContinuousMosBinding(
      "sky130-nfet-g5v0d10v5",
      "sky130_fd_pr__nfet_g5v0d10v5",
      "nmos",
      "10u",
      "500n",
    ),
    // Drain-extended devices are drawn with the DMOS symbols. The 16 V pair
    // is modelled only at a few sizes, its defaults among them.
    sky130MosBinding(
      "sky130-nfet-g5v0d16v0",
      "sky130_fd_pr__nfet_g5v0d16v0",
      "ndmos",
      "5u",
      "700n",
      {
        nativeElement: "xmain1.msky130_fd_pr__nfet_g5v0d16v0__base",
        modelledSizes: SKY130_NFET_16V_SIZES,
      },
    ),
    sky130MosBinding(
      "sky130-pfet-g5v0d16v0",
      "sky130_fd_pr__pfet_g5v0d16v0",
      "pdmos",
      "5u",
      "660n",
      {
        nativeElement: "xmain1.msky130_fd_pr__pfet_g5v0d16v0__base",
        modelledSizes: SKY130_PFET_16V_SIZES,
      },
    ),
    // Each 20 V wrapper's own channel (w_*/hvnel_*/l_* in its volare
    // subcircuit file), in micrometres.
    sky130FixedMosBinding(
      "sky130-nfet-20v0",
      "sky130_fd_pr__nfet_20v0",
      "ndmos",
      { length: "2.95", width: "29.41" },
    ),
    sky130FixedMosBinding(
      "sky130-nfet-20v0-nvt",
      "sky130_fd_pr__nfet_20v0_nvt",
      "ndmos",
      { length: "1.5", width: "30" },
    ),
    sky130FixedMosBinding(
      "sky130-nfet-20v0-zvt",
      "sky130_fd_pr__nfet_20v0_zvt",
      "ndmos",
      { length: "5", width: "30" },
    ),
    sky130FixedMosBinding(
      "sky130-pfet-20v0",
      "sky130_fd_pr__pfet_20v0",
      "pdmos",
      { length: "0.5", width: "30" },
    ),
    sky130ContinuousMosBinding(
      "sky130-pfet-01v8-hvt",
      "sky130_fd_pr__pfet_01v8_hvt",
      "pmos",
      "1u",
      "150n",
    ),
    // The standard cells' latch devices (#2498). Their library models them
    // only at the cells' own sizes: L 0.15 to 0.18 µm, W 0.36 to 0.42 µm
    // (sky130_fd_pr__special_{nfet_01v8,pfet_01v8_hvt}__tt.pm3.spice).
    sky130MosBinding(
      "sky130-special-nfet-01v8",
      "sky130_fd_pr__special_nfet_01v8",
      "nmos",
      "360n",
      "150n",
      sky130Limits(1.5e-7, 1.8e-7, 3.6e-7),
    ),
    sky130MosBinding(
      "sky130-special-pfet-01v8-hvt",
      "sky130_fd_pr__special_pfet_01v8_hvt",
      "pmos",
      "360n",
      "150n",
      sky130Limits(1.5e-7, 1.8e-7, 3.6e-7),
    ),
    sky130ContinuousMosBinding(
      "sky130-pfet-g5v0d10v5",
      "sky130_fd_pr__pfet_g5v0d10v5",
      "pmos",
      "20u",
      "500n",
    ),
    sky130GenericPolyResistorBinding(),
    sky130ResistorBinding("sky130-res-high-po", "sky130_fd_pr__res_high_po"),
    sky130ResistorBinding("sky130-res-xhigh-po", "sky130_fd_pr__res_xhigh_po"),
    sky130MimCapBinding("sky130-cap-mim-m3-1", "sky130_fd_pr__cap_mim_m3_1"),
    sky130MimCapBinding("sky130-cap-mim-m3-2", "sky130_fd_pr__cap_mim_m3_2"),
    sky130VaractorBinding(),
    ...sky130InductorBindings("sky130-ind-03-90", "sky130_fd_pr__ind_03_90"),
    ...sky130InductorBindings("sky130-ind-05-125", "sky130_fd_pr__ind_05_125"),
    ...sky130InductorBindings("sky130-ind-05-220", "sky130_fd_pr__ind_05_220"),
    sky130VerticalPnpBinding(
      "sky130-pnp-05v5-w0p68l0p68",
      "sky130_fd_pr__pnp_05v5_W0p68L0p68",
    ),
    // The 3.4 um emitter stays below its high-injection knee at currents
    // where the 0.68 um one does not (#1614).
    sky130VerticalPnpBinding(
      "sky130-pnp-05v5-w3p40l3p40",
      "sky130_fd_pr__pnp_05v5_W3p40L3p40",
    ),
    {
      id: "sky130-npn-05v5-w1p00l1p00",
      libraryId: "sky130_fd_pr",
      masterName: "sky130_fd_pr__npn_05v5_W1p00L1p00",
      invocationKind: "external-subcircuit",
      symbolId: "npn",
      nativeSource: "models_bjt.spice",
      acceptsSpiceScalars: true,
      deviceClass: "bjt",
      terminals: bjtTerminalsWithSubstrate(),
      parameters: [bjtMultiplier],
    },
    // N+ in P-well and P+ in N-well, the 5 V junction diodes.
    sky130DiodeBinding(
      "sky130-diode-pw2nd-05v5",
      "sky130_fd_pr__diode_pw2nd_05v5",
    ),
    sky130DiodeBinding(
      "sky130-diode-pd2nw-05v5",
      "sky130_fd_pr__diode_pd2nw_05v5",
    ),
    sg13MosBinding("sg13g2-lv-nmos", "sg13_lv_nmos", "nmos", "150n", "130n"),
    sg13MosBinding("sg13g2-lv-pmos", "sg13_lv_pmos", "pmos", "150n", "130n"),
    sg13MosBinding("sg13g2-hv-nmos", "sg13_hv_nmos", "nmos", "300n", "450n"),
    sg13MosBinding("sg13g2-hv-pmos", "sg13_hv_pmos", "pmos", "300n", "400n"),
    sg13NpnBinding("sg13g2-npn13g2", "npn13G2", {
      emitterLength: "900n",
      emitterWidth: "70n",
      maxLength: "900n",
      maxCount: 10,
      nativeLength: "960n",
    }),
    sg13NpnBinding("sg13g2-npn13g2l", "npn13G2l", {
      emitterLength: "1u",
      emitterWidth: "70n",
      maxLength: "2.5u",
      maxCount: 4,
      nativeLength: "2.5u",
    }),
    sg13NpnBinding("sg13g2-npn13g2v", "npn13G2v", {
      emitterLength: "1u",
      emitterWidth: "120n",
      maxLength: "5u",
      maxCount: 4,
      nativeLength: "2.5u",
    }),
    {
      // Canvas starts with the area and perimeter of a 0.7 µm by 2 µm emitter.
      id: "sg13g2-pnpmpa",
      libraryId: "sg13g2_pr",
      masterName: "pnpMPA",
      invocationKind: "external-subcircuit",
      symbolId: "pnp",
      nativeSource: "models/sg13g2_hbt_mod.lib",
      acceptsSpiceScalars: true,
      deviceClass: "bjt",
      terminals: sg13Canvas(["c", "b", "e"]),
      parameters: [
        {
          ...sg13Length(
            "a",
            "A",
            "1.4p",
            "Emitter area in square metres",
            "none",
            0,
            "m²",
            "2p",
          ),
          required: false,
        },
        {
          ...sg13Length(
            "p",
            "P",
            "5.4u",
            "Emitter perimeter in metres, unused by the deterministic card",
            "none",
            1,
            "m",
            "6u",
          ),
          required: false,
        },
        sg13Count("m", "M", "Parallel device count", 2),
      ],
    },
    sg13ResistorBinding("sg13g2-rsil", "rsil", "500n", false),
    sg13ResistorBinding("sg13g2-rppd", "rppd", "500n", true),
    sg13ResistorBinding("sg13g2-rhigh", "rhigh", "960n", true),
    sg13g2Tap("ptap1"),
    sg13g2Tap("ntap1"),
    sg13MimBinding("sg13g2-cap-cmim", "cap_cmim", "7u"),
    sg13MimBinding("sg13g2-cap-rfcmim", "cap_rfcmim", "10u", "5u"),
    sg13VaricapBinding(),
  ];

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
): ReviewedExternalDeviceBinding | undefined {
  const binding = reviewedExternalBindingForMaster(masterName);
  return binding?.terminals.length === terminalCount ? binding : undefined;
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
  return binding &&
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
): ReviewedExternalDeviceBinding | undefined {
  return resolveReviewedExternalBinding(
    masterName,
    terminalNames,
    standardCellBindingForMaster(masterName)?.symbolId,
  );
}

/**
 * The process each reviewed library belongs to: a PDK's standard cells ride
 * with its primitives. A retired process's library belongs to Custom.
 */
export const LIBRARY_PROCESS: Readonly<
  Record<ReviewedExternalDeviceBinding["libraryId"], string>
> = {
  sky130_fd_pr: "sky130",
  sky130_fd_sc_hd: "sky130",
  sg13g2_pr: "sg13g2",
  sg13g2_stdcell: "sg13g2",
  tcbn28hpcplusbwp12t30p140: "custom",
};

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
        : binding.libraryId === "sg13g2_pr"
          ? `${reference} has ${found.parameter} ${found.text}, outside the supported ${found.bound} ${found.role === "width" ? widthRole : "length"} of ${micrometres(found.limit)} for ${binding.masterName}. Adjust the dimension or restore the model defaults.`
          : sizeOutOfRangeMessage(reference, binding.masterName, found),
  }));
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
