import { deviceDescriptor } from "../registry.js";
import { PROCESS_PACKAGES, type ProcessPackageId } from "@icm/model";
import type { ReviewedExternalDeviceBinding } from "../reviewed-external.js";
import type { ProcessPassiveDensities } from "../passive-densities.js";
import { devicePackages } from "./catalog.generated.js";

export interface ProcessDevices {
  readonly devices: readonly ReviewedExternalDeviceBinding[];
  readonly densities?: ProcessPassiveDensities;
}

interface Registration {
  readonly id: ProcessPackageId;
  readonly libraryId: string;
  readonly targets: Readonly<Record<string, string>>;
  readonly drainExtended?: Readonly<Record<string, string>>;
  readonly profileId: string;
  readonly masters: readonly string[];
}

/** An unqualified SPICE master must have a unique public drawing across packages. */
export function registerProcessDevices(
  installed: readonly Registration[],
  definitions: Readonly<Record<ProcessPackageId, ProcessDevices>>,
): readonly ReviewedExternalDeviceBinding[] {
  const ids = new Set<string>();
  const masters = new Set<string>();
  return installed.flatMap((pkg) => {
    const { devices, densities } = definitions[pkg.id];
    const fail = (message: string): never => {
      throw Error(pkg.id + ": " + message);
    };
    const active = new Map<string, ReviewedExternalDeviceBinding>();
    for (const device of devices) {
      const master = device.masterName.toLowerCase();
      if (device.libraryId !== pkg.libraryId)
        fail("wrong libraryId for " + device.id);
      if (ids.has(device.id)) fail("duplicate binding id " + device.id);
      ids.add(device.id);
      if (!device.legacy) {
        if (masters.has(master)) fail("duplicate master " + master);
        masters.add(master);
        active.set(master, device);
      }
      const unique = (values: readonly string[], field: string) => {
        if (new Set(values.map((v) => v.toLowerCase())).size !== values.length)
          fail("duplicate " + field + " for " + master);
      };
      const pins = deviceDescriptor(device.symbolId)?.pinOrder;
      const visible = device.terminals.filter(
        (t) => t.interaction === "canvas",
      );
      if (
        !pins ||
        pins.length !== visible.length ||
        visible.some((t) => !pins.includes(t.pinName))
      )
        fail("invalid Symbol pin mapping for " + master);
      if (!device.terminals.length) fail("missing terminals for " + master);
      if (
        device.invocationKind === "external-model" &&
        (device.deviceClass !== "diode" ||
          device.terminals.length !== 2 ||
          device.terminals.some(
            (terminal, index) =>
              terminal.interaction !== "canvas" ||
              terminal.pinName !== ["A", "K"][index] ||
              terminal.targetName !== terminal.pinName,
          ))
      )
        fail("invalid primitive model interface for " + master);
      unique(
        device.terminals.map((t) => t.targetName),
        "terminal",
      );
      unique(
        device.terminals.map((t) => t.nativeName ?? t.targetName),
        "native terminal",
      );
      unique(
        device.terminals.map((t) => t.pinName),
        "pin",
      );
      unique(
        device.parameters.map((p) => p.name),
        "argument",
      );
      unique(
        device.parameters.map((p) => String(p.spiceOrder)),
        "argument order",
      );
      unique(
        // A native compatibility spelling may also be the generated
        // keyword of a public argument. The call resolver rejects supplying both.
        device.parameters
          .filter(
            (p) => p.authoringVisibility !== "compatibility" || p.profileCall,
          )
          .map((p) => p.profileCall?.name ?? p.name),
        "Profile argument",
      );
      for (const p of device.parameters)
        if (p.profileCall && p.profileCall.profileId !== pkg.profileId)
          fail("unknown Profile for " + master + "." + p.name);
    }
    for (const [symbol, name] of Object.entries({
      ...pkg.targets,
      ...pkg.drainExtended,
    }))
      if (active.get(name.toLowerCase())?.symbolId !== symbol)
        fail("invalid target " + symbol + " " + name);
    for (const name of pkg.masters)
      if (!active.has(name.toLowerCase()))
        fail("unbound Profile master " + name);
    for (const [name, density] of Object.entries(densities?.devices ?? {}))
      if (active.get(name.toLowerCase())?.deviceClass !== density.kind)
        fail("invalid density " + name);
    return devices;
  });
}

export const processDensities: Readonly<
  Record<string, ProcessPassiveDensities>
> = Object.fromEntries(
  PROCESS_PACKAGES.flatMap(({ id }) => {
    const { densities } = devicePackages[id];
    return densities ? [[id, densities]] : [];
  }),
);
