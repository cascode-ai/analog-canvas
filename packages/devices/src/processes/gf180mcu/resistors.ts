import type {
  ReviewedExternalDeviceBinding,
  ReviewedExternalParameterBinding,
} from "../../reviewed-external.js";

// The wrapper reads l and w from scope on omission. Placement still supplies legal dimensions.
const originalPoly = {
  libraryId: "gf180mcu_fd_pr",
  invocationKind: "external-subcircuit",
  nativeSource: "sm141064.spice",
  acceptsSpiceScalars: true,
  id: "gf180mcu-ppolyf-u-1k",
  masterName: "ppolyf_u_1k",
  deviceClass: "resistor",
  symbolId: "resistor",
  terminals: [
    { targetName: "1", pinName: "1", interaction: "canvas" },
    { targetName: "2", pinName: "2", interaction: "canvas" },
    {
      targetName: "3",
      pinName: "3",
      interaction: "property",
      role: "substrate",
    },
  ],
  parameters: [
    {
      name: "r_length",
      label: "R_LENGTH",
      unitHint: "m",
      required: false,
      editor: "text",
      placeholder: "10u",
      help: "Physical length in metres. The effective strip length is s × (r_length − 77 pm).",
      displayRole: "length",
      defaultValue: "10u",
      numericLimits: { minimum: 7.7e-11, exclusiveMinimum: true },
      spiceOrder: 0,
    },
    {
      name: "r_width",
      label: "R_WIDTH",
      unitHint: "m",
      required: false,
      editor: "text",
      placeholder: "2u",
      help: "Physical width in metres. The nominal effective width subtracts 29.6 nm.",
      displayRole: "width",
      defaultValue: "2u",
      numericLimits: { minimum: 2.96e-8, exclusiveMinimum: true },
      spiceOrder: 1,
    },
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
    {
      name: "par",
      label: "PAR",
      unitHint: "",
      required: false,
      editor: "text",
      placeholder: "1",
      help: "Accepted by the native wrapper. Its body does not use this parameter.",
      displayRole: "none",
      targetDefaultValue: "1",
      spiceOrder: 3,
    },
    {
      name: "s",
      label: "S",
      unitHint: "",
      required: false,
      editor: "text",
      placeholder: "1",
      help: "Scales strip and end lengths.",
      displayRole: "none",
      targetDefaultValue: "1",
      numericLimits: { minimum: 0, exclusiveMinimum: true },
      spiceOrder: 4,
    },
  ],
  unsupportedArguments: ["w", "l"],
} as const satisfies ReviewedExternalDeviceBinding;

type ThirdTerminal = "substrate" | "well" | null;

type ResistorDefinition = readonly [
  masterName: string,
  thirdTerminal: ThirdTerminal,
  lengthOffset: number,
  widthOffset: number,
];

// Twice r_dl and r_dw, in metres, from the deterministic sm141064.spice wrappers.
const definitions: readonly ResistorDefinition[] = [
  ["nplus_u", "substrate", 4e-11, -1e-7],
  ["pplus_u", "well", 1e-10, 5.5e-8],
  ["nplus_s", "substrate", 7e-11, -2.5e-8],
  ["pplus_s", "well", 7e-11, -1e-7],
  ["nwell", "substrate", 2.04e-8, 4.44e-7],
  ["npolyf_u", "substrate", 1.696e-10, 5.3e-8],
  ["ppolyf_u", "substrate", 4e-11, 5.1e-8],
  ["npolyf_s", "substrate", 3e-11, 1.3e-8],
  ["ppolyf_s", "substrate", 3e-10, 1.5e-8],
  ["ppolyf_u_2k", "substrate", -1.864e-7, 4.512e-8],
  ["ppolyf_u_1k_6p0", "substrate", 7.7e-11, 2.96e-8],
  ["ppolyf_u_2k_6p0", "substrate", -1.864e-7, 4.512e-8],
  ["ppolyf_u_3k", "substrate", -1.864e-7, 4.512e-8],
  ["rm1", null, 0, 0],
  ["rm2", null, 0, 0],
  ["rm3", null, 0, 0],
  ["rm4", null, 0, 0],
  ["tm6k", null, 0, 0],
  ["tm9k", null, 0, 0],
  ["tm11k", null, 0, 0],
  ["tm30k", null, 0, 0],
];

function dimension(
  parameter: (typeof originalPoly.parameters)[0 | 1],
  offset: number,
): ReviewedExternalParameterBinding {
  const name = parameter.displayRole;
  return {
    ...parameter,
    help: `Physical ${name} in metres. Use a positive drawn value and effective ${name}.`,
    numericLimits: { minimum: Math.max(0, offset), exclusiveMinimum: true },
  };
}

export const gf180Resistors: readonly ReviewedExternalDeviceBinding[] = [
  originalPoly,
  ...definitions.map(
    ([
      masterName,
      thirdTerminal,
      lengthOffset,
      widthOffset,
    ]): ReviewedExternalDeviceBinding => {
      const [positive, negative, substrate] = originalPoly.terminals;
      const [length, width, temperature, parallel, scale] =
        originalPoly.parameters;
      const terminals = [positive, negative];
      const extraTerminals =
        thirdTerminal === "well"
          ? [
              {
                targetName: "3",
                pinName: "3",
                interaction: "property",
                supply: "VDD",
              } as const,
            ]
          : thirdTerminal === "substrate"
            ? [substrate]
            : [];
      const supplementary =
        masterName === "tm30k"
          ? [parallel, scale, temperature]
          : [temperature, parallel, scale];
      return {
        ...originalPoly,
        id: `gf180mcu-${masterName.replaceAll("_", "-")}`,
        masterName,
        terminals: [...terminals, ...extraTerminals],
        parameters: [
          dimension(length, lengthOffset),
          dimension(width, widthOffset),
          ...supplementary.map((parameter, index) => ({
            ...parameter,
            spiceOrder: index + 2,
          })),
        ],
      };
    },
  ),
];
