import type {
  ReviewedExternalDeviceBinding,
  ReviewedExternalParameterBinding,
} from "../../reviewed-external.js";

const mosMasters = [
  "cap_nmos_03v3",
  "cap_pmos_03v3",
  "cap_nmos_06v0",
  "cap_pmos_06v0",
  "cap_nmos_03v3_b",
  "cap_pmos_03v3_b",
  "cap_nmos_06v0_b",
  "cap_pmos_06v0_b",
] as const;
const mimDensities = ["1f0", "1f5", "2f0"] as const;
const mimMetalPairs = ["m2m3", "m3m4", "m4m5", "m5m6"] as const;

const dimension = (
  axis: "length" | "width",
  order: number,
): ReviewedExternalParameterBinding => ({
  name: `c_${axis}`,
  label: `C_${axis.toUpperCase()}`,
  unitHint: "m",
  required: false,
  editor: "text",
  placeholder: "10u",
  help: `Top plate ${axis} in metres. If omitted, the native wrapper reads ${axis[0]} from its parameter scope.`,
  displayRole: axis,
  defaultValue: "10u",
  numericLimits: { minimum: 0, exclusiveMinimum: true },
  spiceOrder: order,
});

const parameters = [
  dimension("length", 0),
  dimension("width", 1),
  {
    name: "dtemp",
    label: "DTEMP",
    unitHint: "°C",
    required: false,
    editor: "text",
    placeholder: "0",
    help: "Temperature offset from the simulation temperature.",
    displayRole: "none",
    targetDefaultValue: "0",
    spiceOrder: 2,
  },
] as const satisfies readonly ReviewedExternalParameterBinding[];

const par = {
  name: "par",
  label: "PAR",
  unitHint: "",
  required: false,
  editor: "text",
  placeholder: "1",
  help: "Accepted by the native MIM wrapper. Its body does not use this parameter.",
  displayRole: "none",
  targetDefaultValue: "1",
  spiceOrder: 3,
} as const satisfies ReviewedExternalParameterBinding;

function capacitor(
  masterName: string,
  family: "moscap" | "mimcap",
  nativeSource: "sm141064.spice" | "sm141064_mim.spice",
): ReviewedExternalDeviceBinding {
  const mim = family === "mimcap";
  return {
    id: `gf180mcu-${masterName.replaceAll("_", "-")}`,
    libraryId: "gf180mcu_fd_pr",
    masterName,
    invocationKind: "external-subcircuit",
    symbolId: "capacitor",
    deviceClass: "capacitor",
    nativeSource,
    acceptsSpiceScalars: true,
    // Pin 1 is the top plate. Pin 2 is the bottom plate or MOS well/body
    // electrode. Even the _b calls have no independent third terminal.
    terminals: [
      { targetName: "1", pinName: "1", interaction: "canvas" },
      { targetName: "2", pinName: "2", interaction: "canvas" },
    ],
    parameters: mim ? [...parameters, par] : parameters,
    unsupportedArguments: mim
      ? ["l", "w", "m", "mf", "mult"]
      : ["l", "w", "m", "mf", "mult", "par"],
  };
}

export const gf180Capacitors = [
  ...mosMasters.map((master) => capacitor(master, "moscap", "sm141064.spice")),
  ...mimDensities.map((density) =>
    capacitor(`cap_mim_${density}ff`, "mimcap", "sm141064.spice"),
  ),
  ...mimMetalPairs.flatMap((pair) =>
    mimDensities.map((density) =>
      capacitor(
        `cap_mim_${density}_${pair}_noshield`,
        "mimcap",
        "sm141064_mim.spice",
      ),
    ),
  ),
];
