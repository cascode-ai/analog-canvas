import { z } from "zod";

const name = z.string().min(1).max(128);
const text = z.string();
const positive = z.number().positive();
const range = z
  .tuple([positive, positive])
  .refine(([low, high]) => low <= high);
const pair = z.strictObject({ name, value: text });
const terminal = z.strictObject({
  targetName: name,
  pinName: name,
  nativeName: name.optional(),
  interaction: z.enum(["canvas", "property"]),
  role: z.enum(["substrate", "floating"]).optional(),
  supply: z.enum(["VDD", "VSS"]).optional(),
});
const parameter = z.strictObject({
  name,
  label: text,
  required: z.boolean(),
  editor: z.enum(["text", "decimal", "select"]),
  placeholder: text,
  help: text,
  displayRole: z.enum([
    "value",
    "width",
    "length",
    "multiplier",
    "finger-count",
    "none",
  ]),
  unitHint: text.optional(),
  defaultValue: text.optional(),
  targetDefaultValue: text.optional(),
  targetUnit: z.literal("micrometre").optional(),
  spiceOrder: z.number().int().nonnegative(),
  alsoParallelM: z.literal(true).optional(),
  profileCall: z.strictObject({ name, profileId: name }).optional(),
  numericLimits: z
    .strictObject({
      minimum: z.number().optional(),
      maximum: z.number().optional(),
      minimumSource: z.literal("PSP103").optional(),
      maximumSource: z.literal("PCell").optional(),
      widthClearance: positive.optional(),
      exclusiveMinimum: z.boolean().optional(),
      integer: z.boolean().optional(),
    })
    .optional(),
  authoringVisibility: z.enum(["primary", "compatibility"]).optional(),
  valueName: text.optional(),
  keywords: z.array(name).optional(),
  expressions: z.boolean().optional(),
  options: z
    .array(
      z.strictObject({
        label: text,
        value: text,
        spellings: z.array(text).optional(),
      }),
    )
    .optional(),
});
const binding = z.strictObject({
  id: name.regex(/^[^-]+-.+$/u),
  libraryId: name,
  masterName: name,
  symbolId: name,
  invocationKind: z.enum(["external-subcircuit", "external-model"]),
  deviceClass: z.enum([
    "mos",
    "resistor",
    "capacitor",
    "inductor",
    "bjt",
    "diode",
    "logic",
  ]),
  terminals: z.array(terminal).min(1),
  parameters: z.array(parameter),
  geometryAlternatives: z
    .array(
      z.strictObject({
        names: z.array(name).min(1),
        allRequired: z.literal(true).optional(),
      }),
    )
    .optional(),
  nativeSource: text.optional(),
  acceptsSpiceScalars: z.literal(true).optional(),
  unsupportedArguments: z.array(name).optional(),
  legacy: z.literal(true).optional(),
  nativeElement: name.optional(),
  nativeMosModel: z.literal("psp103").optional(),
  modelledSizes: z
    .strictObject({
      bins: z.array(z.strictObject({ length: range, width: range })).min(1),
      description: text,
    })
    .optional(),
  sizeLimits: z
    .strictObject({
      length: range,
      widthPerFinger: positive,
      maximumWidthPerFinger: positive.optional(),
      basis: z.literal("model characterization").optional(),
    })
    .optional(),
  fixedParameters: z.array(pair).optional(),
});
const resistor = z.strictObject({
  kind: z.literal("resistor"),
  sheetResistance: positive,
  width: positive.optional(),
  length: z
    .tuple([positive, positive.nullable()])
    .refine(([low, high]) => high === null || low <= high)
    .optional(),
  bends: z
    .strictObject({
      parameter: name,
      kappa: positive,
      spacing: z.number().nonnegative(),
      max: z.number().int().nonnegative(),
    })
    .optional(),
});
const capacitor = z.strictObject({
  kind: z.literal("capacitor"),
  area: positive,
  perimeter: z.number().nonnegative(),
  side: range.optional(),
  maxValue: positive.optional(),
});

export const processDevicesSchema = z.strictObject({
  devices: z.array(binding).min(1),
  densities: z
    .strictObject({
      grid: positive,
      devices: z.record(
        name,
        z.discriminatedUnion("kind", [resistor, capacitor]),
      ),
    })
    .optional(),
});
