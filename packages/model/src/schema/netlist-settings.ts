import { z } from "zod";
import { PROCESS_PACKAGES } from "./process-catalog.generated.js";
export { PROCESS_PACKAGES };
export type PrimitiveLibraryId = (typeof PROCESS_PACKAGES)[number]["libraryId"];
export type ProcessPackageId = (typeof PROCESS_PACKAGES)[number]["id"];
export function processPackage(id: string) {
  return PROCESS_PACKAGES.find((pkg) => pkg.id === id);
}
export const NETLIST_PROFILE_IDS = [
  "abstract",
  ...PROCESS_PACKAGES.map((p) => p.id),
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

// A portable Project can outlive its installed package. Selection and new
// authoring still use NETLIST_PROFILE_IDS, never this storage grammar.
const processId = z
  .string()
  .max(128)
  .regex(/^[a-z][a-z0-9_]*$/u);
export function installedProcess(
  id: string,
): id is (typeof NETLIST_PROFILE_IDS)[number] {
  return NETLIST_PROFILE_IDS.some((available) => available === id);
}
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
