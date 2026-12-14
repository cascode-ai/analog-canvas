# Process packages

Status: `accepted`

Primary owner: `packages/devices`

A built-in package connects [design calls](netlist-export.md#process-configuration) to a [browser Profile](simulation-execution.md). For private models follow the [netlist export contract](netlist-export.md#process-configuration).

## Rules

- Put one package in [processes](../../packages/devices/src/processes) under its stable ID. Follow the [versioned manifest schema and validator](../../packages/model/scripts/process-packages.mjs). Version 1 admits a flat built-in ngspice model bundle or the existing SG13G2 OSDI implementation. Introduce another engine as a separately reviewed capability.
- Declare devices using [ProcessDevices](../../packages/devices/src/processes/registry.ts) and the [binding contract](../../packages/devices/src/reviewed-external.ts). Supply data only. Keep callbacks, process-name tests and model-specific conversion code out of consumers. Each publicly selectable master has one drawing. Retain old drawings as legacy bindings.
- Declare whether a binding calls a subcircuit or a native model. A direct diode captures its declared A/K interface and primitive class in the Project. Keep model cards inside native subcircuits scoped to their owner.
- Match the Symbol's stable pins. Keep the formal order of the pinned native call, including property terminals. Store the portable spelling in `targetName` and the native spelling in `nativeName` when they differ. A property terminal's Net belongs to its instance. Declare a rail-backed property terminal when the native interface calls for a supply default.
- Keep the native literal for omission in `targetDefaultValue` and a legal design seed in `defaultValue`. Capture a symbolic native default as an optional formal without a literal. Structural export must preserve omission even when the package is absent. Give each argument its native meaning, order, units and validity bounds. Keep layout limits separate from model bins. Profile aliases apply to generated simulation calls only.
- Keep compatible revisions additive. Preserve existing IDs and the [electrical interface fingerprints](../../packages/devices/src/processes/gf180mcu/interfaces.json). Changing the meaning of a saved binding requires an explicit migration, a saved Project regression and review of the changed fingerprints. Reject unsupported manifest versions before publishing a catalogue.

## Authoring and acceptance

1. Pin an upstream revision with redistribution rights. Preserve the original files and license. For a built-in Profile, supply a section adapter and all model files in one browser directory. Match the [runtime measurement](../../apps/editor/src/features/simulation/browser-ngspice/browser-ngspice-environment.ts) and declare the browser simulator identity, startup, sections, analyses and admitted masters.
2. Use the [GF180MCU manifest](../../packages/devices/src/processes/gf180mcu/manifest.json), [devices](../../packages/devices/src/processes/gf180mcu/devices.ts) and [Profile](../../containers/ngspice/gf180mcu/profile.json) as an example. A new ordinary device needs a binding, any family target, the native dependency and measured references. Extend the same package to add a passive. For this example set the resistor's physical dimensions in metres and bind terminal 3 independently of pins 1 and 2.
3. Pin each reference, its auxiliary decks, tables and inline stimuli under `evidence`. Recompute `referenceDigest` only after replaying the measurements. Run `pnpm pdk:generate` then `pnpm --filter @icm/netlist... --if-present build`. Compare the built devices with `electricalInterfaces` from the validator before recording new fingerprints. Run `pnpm agent-api:artifacts` when the process enum changes. Commit the generated files with the package.
4. Run the [package checks](../../scripts/pdk-packages.test.mjs) and [inventory](simulation-execution.md#device-inventory). Adapt the [availability test](../../apps/editor/src/features/simulation/browser-ngspice/gf180mcu-availability.test.ts) to the new package, saved Project and bindings. Check the installed, absent and restored states by moving the package outside the registry and back, regenerating and rebuilding each time. Check the process choices, execution dependencies and measurement claims together. Confirm the [missing package behavior](netlist-export.md#process-configuration) in both export dialects.
5. Compare independent native experiments and the prepared browser calls at each advertised condition. Test incorrect units, pin order, corner selection and stale evidence. Verify the [GUI](../../apps/editor/e2e/gf180mcu.spec.ts), [Agent, import and saved Project](../../apps/editor/src/features/simulation/browser-ngspice/gf180mcu-passive.test.ts) and both export dialects.

## Reproduce the GF180MCU example

Use the [native experiments](../../netlists/gf180mcu) and their adjacent JSON files for the simulator identity, expected values and tolerances. Copy the [model files](../../apps/editor/src/features/simulation/browser-ngspice/gf180mcu) and the three `.sp` decks into an empty directory under `plan/`. There, run `ngspice -n -b mos.sp`, `ngspice -n -b poly.sp` and `ngspice -n -b inverter.sp`. Repeat with each JSON corner in the corresponding `.lib sm141064.spice` line using the [GF180MCU section combinations and switches](simulation-execution.md#gf180mcu-profile).

Read the signed drain currents as the negatives of the voltage source currents. The MOS deck writes the signed gate response for each polarity in siemens. Use `-1/I` for each resistance in ohms, the real and imaginary sensing source currents in amperes for terminal 3, and `v(out)` in volts for the transfer curve. Compare every point using `absolute + relative × |reference|`. A missing relative tolerance means zero.

After reviewing the measurements, inspect the reference digest and electrical fingerprints from the repository root with Node in module mode. Update only the reviewed entries. The generator rejects a stale reference digest and the package tests check the fingerprints.

```js
import { readFileSync } from "node:fs";
import {
  electricalInterfaces,
  referenceDigest,
} from "./packages/model/scripts/process-packages.mjs";
import { devicePackages } from "./packages/devices/dist/processes/catalog.generated.js";

const read = (path) => JSON.parse(readFileSync(path, "utf8"));
const pkg = read("packages/devices/src/processes/gf180mcu/manifest.json");
console.log(referenceDigest(pkg, read("containers/ngspice/" + pkg.profile)));
console.log(electricalInterfaces(devicePackages[pkg.id].devices));
```

After generation and build, run `pnpm test:local scripts/pdk-packages.test.mjs apps/editor/src/features/simulation/browser-ngspice/gf180mcu-`, `pnpm test:e2e:local apps/editor/e2e/gf180mcu.spec.ts` and `pnpm pdk:coverage`. With the package removed run only the package checks, `gf180mcu-availability.test.ts` and the inventory.
