import type {
  ReviewedExternalDeviceBinding,
  ReviewedExternalParameterBinding,
} from "../../reviewed-external.js";

/** IHP 5e6d592e, resistors_mod.lib. Both tap wrappers drive R1 with R alone. */
export const sg13g2Tap = (
  masterName: "ptap1" | "ntap1",
): ReviewedExternalDeviceBinding => ({
  id: `sg13g2-${masterName}`,
  libraryId: "sg13g2_pr",
  masterName,
  nativeSource: "models/resistors_mod.lib",
  acceptsSpiceScalars: true,
  invocationKind: "external-subcircuit",
  deviceClass: "resistor",
  symbolId: "resistor",
  terminals: ["1", "2"].map((pinName) => ({
    targetName: pinName,
    pinName,
    interaction: "canvas",
  })),
  parameters: (
    [
      ["r", "Resistance", "Ω", "262.8", "Contact resistance in ohms."],
      [
        "w",
        "Width",
        "m",
        "0.78u",
        "Contact width in metres. The wrapper uses R to set resistance.",
      ],
      [
        "l",
        "Length",
        "m",
        "0.78u",
        "Contact length in metres. The wrapper uses R to set resistance.",
      ],
      ["m", "Multiplier", "", "1", "ngspice parallel subcircuit multiplier."],
    ] as const
  ).map(
    (
      [name, label, unitHint, targetDefaultValue, help],
      spiceOrder,
    ): ReviewedExternalParameterBinding => ({
      name,
      label,
      unitHint,
      required: false,
      // sg13g2_tech.json gives distinct PCell maxima (10000m and 10m).
      numericLimits:
        name === "w" || name === "l"
          ? {
              minimum: 0.78e-6,
              maximum: masterName === "ptap1" ? 10 : 0.01,
              maximumSource: "PCell",
            }
          : { minimum: 0, exclusiveMinimum: true },
      editor: "text",
      placeholder: targetDefaultValue,
      targetDefaultValue,
      help,
      displayRole:
        name === "m" ? "multiplier" : name === "r" ? "value" : "none",
      spiceOrder,
    }),
  ),
});
