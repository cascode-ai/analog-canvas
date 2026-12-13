import { expect, it } from "vitest";
import { PROCESS_PACKAGES } from "@icm/model";
import { devicePackages } from "./catalog.generated.js";
import { registerProcessDevices } from "./registry.js";

it("resolves only installed packages and rejects a shadow master or a dangling target", () => {
  const [first] = PROCESS_PACKAGES;
  const process = devicePackages[first.id];
  const [one, two] = process.devices;
  expect(
    registerProcessDevices([first], devicePackages).map((d) => d.libraryId),
  ).toEqual(process.devices.map(() => first.libraryId));
  expect(() =>
    registerProcessDevices([first], {
      ...devicePackages,
      [first.id]: {
        ...process,
        devices: [one!, { ...two!, masterName: one!.masterName.toUpperCase() }],
      },
    }),
  ).toThrow(/duplicate.*master/i);
  expect(() =>
    registerProcessDevices(
      [{ ...first, targets: { nmos: "missing" } }],
      devicePackages,
    ),
  ).toThrow(/missing/);
});

it("permits a declared compatibility input but never two authorable arguments with one runtime name", () => {
  const pkg = PROCESS_PACKAGES.find((p) => p.id === "sky130")!;
  const pack = devicePackages[pkg.id];
  const mim = pack.devices.find((d) =>
    d.parameters.some((p) => p.profileCall?.name === "mult"),
  )!;
  const publicConflict = {
    ...mim,
    parameters: mim.parameters.map((p) => {
      if (p.name !== "mult") return p;
      const copy = { ...p };
      delete copy.authoringVisibility;
      return copy;
    }),
  };
  expect(registerProcessDevices([pkg], devicePackages)).toContain(mim);
  expect(() =>
    registerProcessDevices([pkg], {
      ...devicePackages,
      [pkg.id]: {
        ...pack,
        devices: pack.devices.map((d) => (d === mim ? publicConflict : d)),
      },
    }),
  ).toThrow(/duplicate Profile argument/);
});

it("rejects a binding with an invented Symbol pin", () => {
  const [pkg] = PROCESS_PACKAGES;
  const pack = devicePackages[pkg.id];
  const device = pack.devices[0]!;
  const invalid = {
    ...device,
    terminals: device.terminals.map((t, i) =>
      i === 0 ? { ...t, pinName: "BAD" } : t,
    ),
  };
  expect(() =>
    registerProcessDevices([pkg], {
      ...devicePackages,
      [pkg.id]: { ...pack, devices: [invalid, ...pack.devices.slice(1)] },
    }),
  ).toThrow(/Symbol pin/);
});
