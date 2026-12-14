import type {
  ReviewedExternalDeviceBinding,
  ReviewedExternalParameterBinding,
  ReviewedExternalTerminalBinding,
} from "../../reviewed-external.js";

const canvasTerminals = ["C", "B", "E"].map((pinName) => ({
  targetName: pinName,
  nativeName: pinName.toLowerCase(),
  pinName,
  interaction: "canvas" as const,
}));
const npnTerminals: readonly ReviewedExternalTerminalBinding[] = [
  ...canvasTerminals,
  {
    targetName: "S",
    nativeName: "s",
    pinName: "S",
    interaction: "property",
    role: "substrate",
  },
];

const parameters: readonly ReviewedExternalParameterBinding[] = [
  {
    name: "m",
    label: "M",
    unitHint: "",
    required: false,
    editor: "text",
    placeholder: "1",
    help: "Parallel electrical copies of this fixed emitter geometry.",
    displayRole: "multiplier",
    targetDefaultValue: "1",
    numericLimits: { minimum: 0, exclusiveMinimum: true },
    spiceOrder: 0,
  },
  {
    name: "par",
    label: "PAR",
    unitHint: "",
    required: false,
    editor: "text",
    placeholder: "1",
    help: "Native mismatch area factor. It affects PNP mismatch when enabled and has no effect in the deterministic corners or in the NPN wrappers.",
    displayRole: "none",
    targetDefaultValue: "1",
    numericLimits: { minimum: 0, exclusiveMinimum: true },
    spiceOrder: 1,
  },
  {
    name: "dtemp",
    label: "DTEMP",
    unitHint: "°C",
    required: false,
    editor: "text",
    placeholder: "0",
    help: "Temperature offset from the experiment temperature.",
    displayRole: "none",
    targetDefaultValue: "0",
    spiceOrder: 2,
  },
];

// sm141064.spice, bjt_mc, reached by bjt_typical, bjt_ff and bjt_ss.
// The master name encodes the fixed emitter dimensions in micrometres.
export const bipolarDevices: readonly ReviewedExternalDeviceBinding[] = [
  "npn_00p54x02p00",
  "npn_00p54x04p00",
  "npn_00p54x08p00",
  "npn_00p54x16p00",
  "npn_05p00x05p00",
  "npn_10p00x10p00",
  "pnp_05p00x00p42",
  "pnp_10p00x00p42",
  "pnp_05p00x05p00",
  "pnp_10p00x10p00",
].map((masterName) => {
  const symbolId = masterName.startsWith("npn") ? "npn" : "pnp";
  return {
    id: `gf180mcu-${masterName.replaceAll("_", "-")}`,
    masterName,
    symbolId,
    libraryId: "gf180mcu_fd_pr",
    invocationKind: "external-subcircuit",
    nativeSource: "sm141064.spice",
    acceptsSpiceScalars: true,
    deviceClass: "bjt",
    terminals: symbolId === "npn" ? npnTerminals : canvasTerminals,
    parameters,
    unsupportedArguments: ["area", "w", "l", "nf", "mult", "we", "le", "nx"],
  };
});
