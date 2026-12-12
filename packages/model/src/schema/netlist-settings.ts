import { z } from "zod";
export const NETLIST_PROFILE_IDS = [
  "abstract",
  "sky130",
  "sg13g2",
  "ics55",
  "gpdk045",
  "custom",
] as const;
export const NETLIST_DEVICE_FAMILIES = [
  "nmos",
  "pmos",
  "depletion-nmos",
  "depletion-pmos",
  "resistor",
  "capacitor",
  "inductor",
  "voltage-source",
  "current-source",
  "npn",
  "pnp",
  "njfet",
  "pjfet",
  "diode",
  "schottky-diode",
  "switch",
] as const;

const processId = z.enum(NETLIST_PROFILE_IDS);
const family = z.enum(NETLIST_DEVICE_FAMILIES);
const scalar = z
  .string()
  .max(1024)
  .regex(/^[^\r\n\0]*$/u);
const master = z
  .string()
  .max(1024)
  .regex(/^(?:[a-z_][a-z0-9_]*)?$/iu);
const parameters = z
  .record(
    z
      .string()
      .max(128)
      .regex(/^[a-z_][a-z0-9_]*$/iu),
    scalar,
  )
  .refine((values) => Object.keys(values).length <= 64);

/** Sparse overrides of product presets. Machine-local library paths stay local. */
export const NetlistSettingsSchema = z.strictObject({
  process: processId,
  profiles: z.partialRecord(
    processId,
    z.strictObject({
      devices: z.partialRecord(
        family,
        z.strictObject({
          target: master,
          parameters,
          substrate: scalar,
        }),
      ),
      targetParameters: z
        .partialRecord(
          family,
          z
            .record(
              master.refine((key) => key === key.toLowerCase()),
              parameters,
            )
            .refine((values) => Object.keys(values).length <= 128),
        )
        .optional(),
    }),
  ),
});
