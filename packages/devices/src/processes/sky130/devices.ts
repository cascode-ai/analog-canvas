import type {
  ReviewedExternalBindingId,
  ReviewedExternalDeviceBinding,
  ReviewedExternalParameterBinding,
  ReviewedExternalTerminalBinding,
} from "../../reviewed-external.js";
import type { ProcessPassiveDensities } from "../../passive-densities.js";
import type { ProcessDevices } from "../registry.js";
import type { ReviewedModelledSizes } from "../../reviewed-external.js";
import { sky130JunctionParameters } from "../../mos-junction-parameters.js";
import {
  parseSpiceNumber,
  projectLengthToSky130Micrometres,
} from "../../geometry-units.js";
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
 * SKY130. Sheet resistance is the model's `rsheet` (google/skywater-pdk-libs-
 * sky130_fd_pr, cells/res_*_po/*.model.spice; the docs' device details give
 * 300 and 2000 Ω/□). MIM: device details CMIMA 2 fF/µm², CMIMP 0.19 fF/µm
 * (skywater-pdk.readthedocs.io/en/main/rules/device-details.html, cap_mim);
 * side 2–30 µm and L from 0.5 µm as open_pdks' generator draws them
 * (sky130/magic/sky130-cap.tcl, sky130-res.tcl). Width 0.35 µm: the narrowest
 * precision resistor (periphery rule rpm.1b). Grid 5 nm: rule x.1b.
 * res_generic_po is left out: the docs do not map it to a sheet resistance.
 */
const SKY130_PASSIVES: ProcessPassiveDensities = {
  grid: 5e-9,
  devices: {
    sky130_fd_pr__res_high_po: {
      kind: "resistor",
      sheetResistance: 317.3885,
      width: 0.35e-6,
      length: [0.5e-6, Number.POSITIVE_INFINITY],
    },
    sky130_fd_pr__res_xhigh_po: {
      kind: "resistor",
      sheetResistance: 2000,
      width: 0.35e-6,
      length: [0.5e-6, Number.POSITIVE_INFINITY],
    },
    sky130_fd_pr__cap_mim_m3_1: {
      kind: "capacitor",
      area: 2e-3,
      perimeter: 0.19e-9,
      side: [2e-6, 30e-6],
    },
    sky130_fd_pr__cap_mim_m3_2: {
      kind: "capacitor",
      area: 2e-3,
      perimeter: 0.19e-9,
      side: [2e-6, 30e-6],
    },
  },
};

const processDevices: ProcessDevices = {
  densities: SKY130_PASSIVES,
  devices: [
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
  ],
};
export default processDevices;
