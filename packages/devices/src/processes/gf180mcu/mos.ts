import type { ReviewedExternalDeviceBinding } from "../../reviewed-external.js";

// sm141064.spice, fets_mm. The limits are BSIM bin bounds, not layout rules.
const mos = {
  libraryId: "gf180mcu_fd_pr",
  invocationKind: "external-subcircuit",
  nativeSource: "sm141064.spice",
  acceptsSpiceScalars: true,
  deviceClass: "mos",
  nativeElement: "m0",
  unsupportedArguments: ["ng", "mult", "mf"],
  sizeLimits: {
    length: [2.8e-7, 5.0001e-5],
    widthPerFinger: 2.2e-7,
    maximumWidthPerFinger: 0.000100001,
  },
  terminals: [
    { nativeName: "d", targetName: "D", pinName: "D", interaction: "canvas" },
    { nativeName: "g", targetName: "G", pinName: "G", interaction: "canvas" },
    { nativeName: "s", targetName: "S", pinName: "S", interaction: "canvas" },
    { nativeName: "b", targetName: "B", pinName: "B", interaction: "canvas" },
  ],
  parameters: [
    {
      name: "w",
      label: "W",
      unitHint: "m",
      required: false,
      editor: "text",
      placeholder: "4u",
      help: "Total gate width in metres. NF divides the width between fingers.",
      displayRole: "width",
      targetDefaultValue: "1e-5",
      defaultValue: "4u",
      numericLimits: { minimum: 0, exclusiveMinimum: true },
      spiceOrder: 0,
    },
    {
      name: "l",
      label: "L",
      unitHint: "m",
      required: false,
      editor: "text",
      placeholder: "0.6u",
      help: "Gate length in metres. Model bins start at 0.28 µm.",
      displayRole: "length",
      targetDefaultValue: "2.8e-7",
      defaultValue: "0.6u",
      numericLimits: { minimum: 0, exclusiveMinimum: true },
      spiceOrder: 1,
    },
    {
      name: "nf",
      label: "NF",
      unitHint: "",
      required: false,
      editor: "text",
      placeholder: "1",
      help: "Number of fingers within one device.",
      displayRole: "finger-count",
      targetDefaultValue: "1",
      defaultValue: "1",
      numericLimits: { minimum: 1, integer: true },
      spiceOrder: 2,
    },
    {
      name: "m",
      label: "M",
      unitHint: "",
      required: false,
      editor: "text",
      placeholder: "1",
      help: "Parallel electrical copies, passed once to M0.",
      displayRole: "multiplier",
      targetDefaultValue: "1",
      defaultValue: "1",
      numericLimits: { minimum: 0, exclusiveMinimum: true },
      spiceOrder: 3,
    },
    {
      name: "as",
      label: "AS",
      unitHint: "m²",
      required: false,
      editor: "text",
      placeholder: "0",
      help: "Source area. Leave empty for the native default.",
      displayRole: "none",
      targetDefaultValue: "0",
      numericLimits: { minimum: 0 },
      spiceOrder: 4,
    },
    {
      name: "ad",
      label: "AD",
      unitHint: "m²",
      required: false,
      editor: "text",
      placeholder: "0",
      help: "Drain area. Leave empty for the native default.",
      displayRole: "none",
      targetDefaultValue: "0",
      numericLimits: { minimum: 0 },
      spiceOrder: 5,
    },
    {
      name: "ps",
      label: "PS",
      unitHint: "m",
      required: false,
      editor: "text",
      placeholder: "0",
      help: "Source perimeter. Leave empty for the native default.",
      displayRole: "none",
      targetDefaultValue: "0",
      numericLimits: { minimum: 0 },
      spiceOrder: 6,
    },
    {
      name: "pd",
      label: "PD",
      unitHint: "m",
      required: false,
      editor: "text",
      placeholder: "0",
      help: "Drain perimeter. Leave empty for the native default.",
      displayRole: "none",
      targetDefaultValue: "0",
      numericLimits: { minimum: 0 },
      spiceOrder: 7,
    },
    {
      name: "nrd",
      label: "NRD",
      unitHint: "",
      required: false,
      editor: "text",
      placeholder: "0",
      help: "Drain diffusion squares. Leave empty for the native default.",
      displayRole: "none",
      targetDefaultValue: "0",
      numericLimits: { minimum: 0 },
      spiceOrder: 8,
    },
    {
      name: "nrs",
      label: "NRS",
      unitHint: "",
      required: false,
      editor: "text",
      placeholder: "0",
      help: "Source diffusion squares. Leave empty for the native default.",
      displayRole: "none",
      targetDefaultValue: "0",
      numericLimits: { minimum: 0 },
      spiceOrder: 9,
    },
    {
      name: "par",
      label: "PAR",
      unitHint: "",
      required: false,
      editor: "text",
      placeholder: "1",
      help: "Mismatch area factor. It does not multiply the electrical current.",
      displayRole: "none",
      targetDefaultValue: "1",
      numericLimits: { minimum: 0, exclusiveMinimum: true },
      spiceOrder: 10,
    },
    {
      name: "dtemp",
      label: "DTEMP",
      unitHint: "°C",
      required: false,
      editor: "text",
      placeholder: "0",
      help: "Accepted by these wrappers but unused by their M0 calls.",
      displayRole: "none",
      targetDefaultValue: "0",
      spiceOrder: 11,
    },
    {
      name: "sa",
      label: "SA",
      unitHint: "m",
      required: false,
      editor: "text",
      placeholder: "0",
      help: "Source diffusion edge to first gate in metres.",
      displayRole: "none",
      targetDefaultValue: "0",
      numericLimits: { minimum: 0 },
      spiceOrder: 12,
    },
    {
      name: "sb",
      label: "SB",
      unitHint: "m",
      required: false,
      editor: "text",
      placeholder: "0",
      help: "Drain diffusion edge to last gate in metres.",
      displayRole: "none",
      targetDefaultValue: "0",
      numericLimits: { minimum: 0 },
      spiceOrder: 13,
    },
    {
      name: "sd",
      label: "SD",
      unitHint: "m",
      required: false,
      editor: "text",
      placeholder: "0",
      help: "Distance between adjacent fingers in metres.",
      displayRole: "none",
      targetDefaultValue: "0",
      numericLimits: { minimum: 0 },
      spiceOrder: 14,
    },
  ],
} as const satisfies Omit<
  ReviewedExternalDeviceBinding,
  "id" | "masterName" | "symbolId"
>;

// Bounds below are from the deterministic BSIM bins, independent of layout rules.
const bins33 = mos.sizeLimits;
const binsN6 = {
  length: [0.6e-6, 50.001e-6],
  widthPerFinger: 0.3e-6,
  maximumWidthPerFinger: 100.001e-6,
} as const;
const binsP6 = {
  length: [0.5e-6, 50.01e-6],
  widthPerFinger: 0.3e-6,
  maximumWidthPerFinger: 100.01e-6,
} as const;
const binsNative = {
  length: [1.8e-6, 50.01e-6],
  widthPerFinger: 0.8e-6,
  maximumWidthPerFinger: 100.01e-6,
} as const;
const bins10 = {
  length: [0.6e-6, 20.01e-6],
  widthPerFinger: 4e-6,
  maximumWidthPerFinger: 50.01e-6,
} as const;

type Parameter = ReviewedExternalDeviceBinding["parameters"][number];
const sab = (
  name: "s_sab" | "d_sab",
  nativeDefault: string,
  spiceOrder: number,
): Parameter => ({
  name,
  label: name.toUpperCase(),
  unitHint: "m",
  required: false,
  editor: "text",
  placeholder: nativeDefault,
  targetDefaultValue: nativeDefault,
  help:
    name === "s_sab"
      ? "Source salicide-block length."
      : "Drain salicide-block length.",
  displayRole: "none",
  numericLimits: { minimum: 0 },
  spiceOrder,
});

type MosOptions = {
  readonly master: string;
  readonly length: string;
  readonly width?: string;
  readonly presetLength: string;
  readonly presetWidth?: string;
  readonly bins:
    | typeof mos.sizeLimits
    | NonNullable<ReviewedExternalDeviceBinding["sizeLimits"]>;
  readonly dss?: readonly [source: string, drain: string];
  readonly hv?: true;
  readonly unusedStress?: true;
  readonly dtempUsed?: true;
  readonly unusedPar?: true;
};

function variant(options: MosOptions): ReviewedExternalDeviceBinding {
  const {
    master,
    length,
    width = "1e-5",
    presetLength,
    presetWidth = "4u",
    bins,
    dss,
    hv,
    unusedStress,
    dtempUsed,
    unusedPar,
  } = options;
  const nativeSource = hv ? "smbb000149.spice" : mos.nativeSource;
  const parameters: Parameter[] = mos.parameters.map((native): Parameter => {
    switch (native.name) {
      case "w":
        return {
          ...native,
          targetDefaultValue: width,
          defaultValue: presetWidth,
          placeholder: presetWidth,
        };
      case "l":
        return {
          ...native,
          targetDefaultValue: length,
          defaultValue: presetLength,
          placeholder: presetLength,
          help: `Gate length in metres. Model bins start at ${bins.length[0] * 1e6} µm.`,
        };
      case "as":
      case "ad":
      case "ps":
      case "pd": {
        if (!hv) return native;
        const { targetDefaultValue: _formula, ...junction } = native;
        return {
          ...junction,
          placeholder: "",
          help: native.help.replace(
            "the native default",
            "the native width-dependent default",
          ),
        };
      }
      case "m":
        return hv || dss
          ? {
              ...native,
              help: "Native multiplicity. The wrapper has series elements, so verify whole-device scaling with separate instances.",
            }
          : native;
      case "dtemp":
        return dtempUsed
          ? {
              ...native,
              help: "Temperature offset in the native drain-series resistance equation.",
            }
          : native;
      case "par":
        return unusedPar
          ? {
              ...native,
              help: "Accepted by the native wrapper. Its body does not use this parameter.",
            }
          : native;
      case "sa":
      case "sb":
      case "sd":
        return unusedStress
          ? {
              ...native,
              help: "Accepted by the native wrapper. Its M0 call forces this parameter to zero.",
            }
          : native;
      case "nf":
      case "nrd":
      case "nrs":
        return native;
    }
  });
  if (dss) parameters.push(sab("s_sab", dss[0], 15), sab("d_sab", dss[1], 16));
  return {
    ...mos,
    id: `gf180mcu-${master.replaceAll("_", "-")}`,
    symbolId: master.startsWith("n") ? "nmos" : "pmos",
    masterName: master,
    nativeSource,
    sizeLimits: bins,
    parameters,
  };
}

export const gf180MosDevices = [
  {
    ...mos,
    id: "gf180mcu-nfet-03v3",
    symbolId: "nmos",
    masterName: "nfet_03v3",
  },
  {
    ...mos,
    id: "gf180mcu-pfet-03v3",
    symbolId: "pmos",
    masterName: "pfet_03v3",
  },
  variant({
    master: "nfet_03v3_dss",
    length: "0.28u",
    width: "10u",
    presetLength: "0.6u",
    bins: bins33,
    dss: ["0.48u", "1.78u"],
  }),
  variant({
    master: "pfet_03v3_dss",
    length: "0.28u",
    width: "10u",
    presetLength: "0.6u",
    bins: bins33,
    dss: ["0.48u", "1.78u"],
  }),
  variant({
    master: "nfet_05v0",
    length: "6e-7",
    width: "1e-6",
    presetLength: "0.8u",
    bins: binsN6,
  }),
  variant({
    master: "pfet_05v0",
    length: "5e-7",
    presetLength: "0.8u",
    bins: binsP6,
  }),
  variant({
    master: "nfet_06v0",
    length: "7e-7",
    presetLength: "0.9u",
    bins: binsN6,
  }),
  variant({
    master: "pfet_06v0",
    length: "5.5e-7",
    presetLength: "0.9u",
    bins: binsP6,
  }),
  variant({
    master: "nfet_06v0_dss",
    length: "0.6u",
    width: "10u",
    presetLength: "0.9u",
    bins: binsN6,
    dss: ["0.28u", "3.78u"],
    unusedStress: true,
  }),
  variant({
    master: "pfet_06v0_dss",
    length: "0.5u",
    width: "10u",
    presetLength: "0.9u",
    bins: binsP6,
    dss: ["0.28u", "2.78u"],
    unusedStress: true,
  }),
  variant({
    master: "nfet_06v0_nvt",
    length: "1.8e-6",
    presetLength: "2.4u",
    presetWidth: "6u",
    bins: binsNative,
    unusedPar: true,
  }),
  variant({
    master: "nfet_10v0_asym",
    length: "0.6e-6",
    width: "25e-6",
    presetLength: "1.2u",
    presetWidth: "18u",
    bins: bins10,
    hv: true,
    dtempUsed: true,
    unusedPar: true,
  }),
  variant({
    master: "pfet_10v0_asym",
    length: "6e-7",
    width: "2.5e-5",
    presetLength: "1.2u",
    presetWidth: "18u",
    bins: bins10,
    hv: true,
    dtempUsed: true,
    unusedPar: true,
  }),
] satisfies readonly ReviewedExternalDeviceBinding[];
