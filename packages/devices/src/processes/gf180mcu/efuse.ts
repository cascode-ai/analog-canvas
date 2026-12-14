import type { ReviewedExternalDeviceBinding } from "../../reviewed-external.js";

// The pinned efuse section models a selected resistance state.
export const gf180Efuse = {
  libraryId: "gf180mcu_fd_pr",
  invocationKind: "external-subcircuit",
  nativeSource: "sm141064.spice",
  acceptsSpiceScalars: true,
  id: "gf180mcu-efuse",
  symbolId: "resistor",
  masterName: "efuse",
  deviceClass: "resistor",
  terminals: [
    { targetName: "in", pinName: "1", interaction: "canvas" },
    { targetName: "out", pinName: "2", interaction: "canvas" },
  ],
  parameters: [
    {
      name: "pblow",
      label: "PBLOW",
      unitHint: "",
      required: false,
      editor: "text",
      placeholder: "0",
      help: "Fuse state. 0 is intact and 1 is blown.",
      displayRole: "none",
      targetDefaultValue: "0",
      numericLimits: { minimum: 0, maximum: 1, integer: true },
      spiceOrder: 0,
    },
  ],
  unsupportedArguments: ["w", "l", "r_length", "r_width", "par", "s", "dtemp"],
} as const satisfies ReviewedExternalDeviceBinding;
