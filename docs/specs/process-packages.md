# Process packages

Status: `accepted`

Primary owner: `packages/devices`

A process package connects [design calls](netlist-export.md#process-configuration) to a [browser Profile](simulation-execution.md).

## Ownership

- [Analog Canvas PDKs](https://github.com/cascode-ai/analog-canvas-pdks) owns the process manifests, declarative devices, Profiles, native assets, licenses and independent qualification. The [GF180MCU package](https://github.com/cascode-ai/analog-canvas-pdks/tree/main/processes/gf180mcu) is a working example.
- Canvas owns the [versioned schema](../../config/pdk-contract-v1.schema.json), registration, design semantics, execution engines and integration tests. Version 1 admits a flat built-in ngspice bundle or the existing SG13G2 OSDI implementation. Extend the contract explicitly for another runtime.
- Package releases contain redistributable assets with pinned upstream revisions, license notices, electrical fingerprints and independent reference decks. Keep application test programs in Canvas and process experiments beside their references.

## Electrical interface

- Give each publicly selectable master one drawing. Match the Symbol's stable pins and preserve the native formal order. Use property terminals for non-canvas pins. A connected property terminal belongs to its instance.
- Declare subcircuit or native model invocation. A direct diode captures its declared A/K interface in the Project. Preserve the owning scope of nested cards.
- Use `targetDefaultValue` for a native literal and `defaultValue` for a legal placement seed. Capture a symbolic default as an optional formal without a literal. Preserve omission through structural export when the package is absent. Keep units, ordering, constraints and Profile aliases in the declaration.
- Compatible releases preserve binding IDs and electrical fingerprints. Add new bindings and keep legacy drawings needed by saved Projects. A changed interface requires a reviewed migration and a saved Project regression.

## Build and release

- Pin exact public artifacts by process, release version, contract version and SHA-256 in [the lock](../../config/pdk-lock.json). Setup verifies archive bytes before installing and reuses matching cached archives. A missing or invalid package fails setup.
- Generate the device catalogue and browser asset registrations from the installed packages. After changing the lock, run `pnpm pdk:sync`, `pnpm pdk:generate` and the applicable Agent artifact generators. Review the generated electrical changes before promotion.
- Set `ANALOG_CANVAS_PDK_CACHE` to reuse the archive cache across checkouts. Run `pnpm pdk:sync -- --cache-only` when the package host is unavailable. Roll back a process by restoring its previous pin and rebuilding.
- Serve the installed runtime artifacts with the application. The browser loads the matching model tree on its first simulation and records process release, upstream revision and verified engine and model digests. Qualification inputs stay in the build environment.
- Verify process authoring and qualification with the [PDK contributor workflow](https://github.com/cascode-ai/analog-canvas-pdks#contribute). Apply the affected application, offline and regional checks before Production acceptance.

## Device capabilities

- [Search the matrix](https://analog-canvas.tokenzhang.com/devices) directly or from **File → Export → Device capabilities** in the web editor. Each release identifies its package digest, upstream revision, Profile, models and engine. Count a master once per library, folding case. Keep legacy drawings with their own binding IDs.
- A selectable drawing or a legacy Project binding registers a structural call. Its native terminal check can remain unverified when a wrapper is missing. Unbound declarations carry a classification and reason. Runtime availability refers to the Profile-managed device, not arbitrary raw SPICE.
- A browser reference describes an experiment. Report agreement only for the binding and conditions of a checked [observation](../../config/pdk-observations.json) or prepared [device replay](../../config/pdk-replays.json). All other combinations remain unverified.
- Device replays compare independent host ngspice decks with emitted calls and browser Worker measurements. AC currents list real then imaginary parts. Export-only runs ground VSS in raw SPICE and retain the Prepare refusal. Circuit runs and WASM-only comparisons establish no host device result. Run `pnpm test:local device-replay.test.ts` to check the installed Worker against these measurements.
- After building, `pnpm pdk:matrix` emits the report. Pass exact masters to narrow it. Keep `pnpm pdk:coverage` for full parameter and archived circuit details. Regenerate the committed report with `pnpm pdk:matrix -- --write` and the [Agent resources](../agent/maintenance.md#edit-and-distribute) together.
- Compare saved reports with `pnpm pdk:compare previous.json candidate.json`. CI checks the merged report against the base when one exists. Review every loss. For an intentional change, commit the emitted JSON with a nonempty `reason` in `config/pdk-changes.json`. Its hashes bind the explanation to both reports. Rerun stale evidence or withdraw the claim. Recover an accidental loss by restoring the previous pin or binding and regenerating both outputs.
