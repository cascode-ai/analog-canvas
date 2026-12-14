import type { ReviewedExternalDeviceBinding } from "../../reviewed-external.js";

/** Top-level level-3 model cards in sm141064.spice / dio. */
const junctionMasters = [
  "diode_nd2ps_03v3",
  "diode_pd2nw_03v3",
  "diode_nw2ps_03v3",
  "diode_nd2ps_06v0",
  "diode_pd2nw_06v0",
  "diode_nw2ps_06v0",
  "diode_pw2dw",
  "diode_dw2ps",
] as const;

const parameters = [
  {
    name: "area",
    label: "Area",
    unitHint: "m²",
    required: false,
    editor: "text",
    placeholder: "4p",
    help: "Junction area in square metres. Enter 4p for 4 µm². Omission uses the native ngspice default of 1.",
    displayRole: "none",
    targetDefaultValue: "1",
    defaultValue: "4p",
    numericLimits: { minimum: 0, exclusiveMinimum: true },
    spiceOrder: 0,
  },
  {
    name: "pj",
    label: "Perimeter",
    unitHint: "m",
    required: false,
    editor: "text",
    placeholder: "8u",
    help: "Junction perimeter in metres. Zero disables the modeled sidewall contribution. Omission defaults to zero.",
    displayRole: "none",
    targetDefaultValue: "0",
    defaultValue: "8u",
    numericLimits: { minimum: 0 },
    spiceOrder: 1,
  },
  {
    name: "m",
    label: "M",
    unitHint: "",
    required: false,
    editor: "text",
    placeholder: "1",
    help: "Native electrical multiplier. W/L geometry follows the simulator's level-3 scaling.",
    displayRole: "multiplier",
    targetDefaultValue: "1",
    defaultValue: "1",
    numericLimits: { minimum: 0, exclusiveMinimum: true },
    spiceOrder: 2,
  },
  {
    name: "dtemp",
    label: "DTEMP",
    unitHint: "°C",
    required: false,
    editor: "text",
    placeholder: "0",
    help: "Temperature offset from circuit temperature. Omission defaults to zero.",
    displayRole: "none",
    targetDefaultValue: "0",
    spiceOrder: 3,
  },
  {
    name: "w",
    label: "W",
    unitHint: "m",
    required: false,
    editor: "text",
    placeholder: "2u",
    help: "Width in metres. Supply W and L together instead of area and perimeter.",
    displayRole: "none",
    targetDefaultValue: "0",
    numericLimits: { minimum: 0, exclusiveMinimum: true },
    spiceOrder: 4,
  },
  {
    name: "l",
    label: "L",
    unitHint: "m",
    required: false,
    editor: "text",
    placeholder: "2u",
    help: "Length in metres. Supply W and L together instead of area and perimeter.",
    displayRole: "none",
    targetDefaultValue: "0",
    numericLimits: { minimum: 0, exclusiveMinimum: true },
    spiceOrder: 5,
  },
] as const satisfies ReviewedExternalDeviceBinding["parameters"];

export const gf180Diodes: readonly ReviewedExternalDeviceBinding[] = [
  ...junctionMasters,
  "sc_diode",
].map((masterName): ReviewedExternalDeviceBinding => {
  const schottky = masterName === "sc_diode";
  return {
    id: `gf180mcu-${masterName.replaceAll("_", "-")}`,
    libraryId: "gf180mcu_fd_pr",
    invocationKind: "external-model",
    masterName,
    symbolId: schottky ? "schottky-diode" : "diode",
    deviceClass: "diode",
    nativeSource: "sm141064.spice",
    acceptsSpiceScalars: true,
    terminals: [
      { targetName: "A", pinName: "A", interaction: "canvas" },
      { targetName: "K", pinName: "K", interaction: "canvas" },
    ],
    geometryAlternatives: [
      { names: ["area", "pj"] },
      { names: ["w", "l"], allRequired: true },
    ],
    parameters: schottky
      ? parameters.map((parameter) => {
          if (parameter.name === "area")
            return {
              ...parameter,
              placeholder: "49.6p",
              defaultValue: "49.6p",
            };
          if (parameter.name === "pj")
            return {
              ...parameter,
              defaultValue: "0",
              help: "Junction perimeter in metres. The pinned Schottky card has zero sidewall coefficients.",
            };
          return parameter;
        })
      : parameters,
  };
});
