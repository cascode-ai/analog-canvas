import type {
  ReviewedExternalBindingId,
  ReviewedExternalDeviceBinding,
  ReviewedExternalParameterBinding,
  ReviewedExternalTerminalBinding,
} from "../../reviewed-external.js";
import type { ProcessPassiveDensities } from "../../passive-densities.js";
import type { ProcessDevices } from "../registry.js";
import { mosJunctionParameters } from "../../mos-junction-parameters.js";
import { parseSpiceNumber } from "../../geometry-units.js";
import { sg13g2Tap } from "./tap.js";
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

/*
 * IHP SG13G2 (IHP-Open-PDK, ihp-sg13g2/libs.tech/ngspice/models): sheet
 * resistance `rsh_*` of cornerRES.lib's res_typ (rsil 7, rppd 260, rhigh
 * 1360 Ω/□); bends as resistors_mod.lib reads them (κ 1.85, ps 0.18 µm; b
 * at most 100 as the binding allows); cmim `cap_carea` 1.5 fF/µm² of
 * cornerCAP.lib's cap_typ and CJSW 0.04 fF/µm of capacitors_mod.lib, at most
 * 8 pF a copy (sg13g2_tech.json `cmim_maxC`). Grid 5 nm: klayout DRC 3.1
 * offgrid. cap_rfcmim is left out: its model is an RF network, not a density.
 */
const SG13G2_PASSIVES: ProcessPassiveDensities = {
  grid: 5e-9,
  devices: {
    rsil: { kind: "resistor", sheetResistance: 7 },
    rppd: {
      kind: "resistor",
      sheetResistance: 260,
      bends: { parameter: "b", kappa: 1.85, spacing: 0.18e-6, max: 100 },
    },
    rhigh: {
      kind: "resistor",
      sheetResistance: 1360,
      bends: { parameter: "b", kappa: 1.85, spacing: 0.18e-6, max: 100 },
    },
    cap_cmim: {
      kind: "capacitor",
      area: 1.5e-3,
      perimeter: 0.04e-9,
      maxValue: 8e-12,
    },
  },
};

const processDevices: ProcessDevices = {
  densities: SG13G2_PASSIVES,
  devices: [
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
  ],
};
export default processDevices;
