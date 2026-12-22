# Simulation Source and Compilation

Status: accepted

Owners: `packages/model`, `packages/edit-engine`, `packages/spice`,
`packages/netlist`, `packages/simulation-service`, `apps/editor`

Related decision: [Simulation rationale](../adr/simulation.md).

## Contract map

This spec owns saved source folders, compilation, mapped edits, drafts,
language assistance and Code interaction. [Execution](simulation-execution.md)
owns Profiles, admission, runs and artifacts; [results](simulation-results.md)
owns numeric records and Spec reports. The Worker prepares saved folders the
same way for Gallery [simulation checks](community-gallery.md#simulation-checks).

## Authored authority

### Saved folder

`project.simulationFolders` holds version-4 source containers (`id`, unique
`name`, `input` with `kind: "source"`, `entry`, `configPath`, `files`,
`circuitBindings`, `dependencies`, optional `drafts`), defined in
[simulation-source.ts](../../packages/model/src/schema/simulation-source.ts).

- Folder edits share structure revision, undo, Cloud Save and recovery.
  Generated text, model bytes, prepared decks, receipts and results are never
  saved authorities.
- Paths are safe virtual relative paths (no host paths, traversal or
  startup-file takeover); authored files, bindings and dependency mounts never
  share a path; entry and config are distinct.
- Missing Cells/files and invalid SPICE/JSON stay saveable as preparation
  diagnostics; unsafe paths, duplicate ownership and invalid Project structure
  are rejected.

### Gallery copies

- Branch with Testbenches and Agent Gallery open copy public folders into an
  independent Project. They carry no prior run, verification or update binding.
- `canvas-test-origin.json` is a removable local comparison record in each
  new or copied folder. It identifies the source entry, available revision and input
  hashes. It cannot verify an author or confer rights. Missing or invalid
  records leave the relationship unconfirmed.
- Compare saved files, bindings, dependency references and drawn conditions.
  A distinct DUT Cell can change sizing without changing the surrounding
  Testbench. Report uncertain drawing edits as unconfirmed. A new folder is
  local. Publication follows [Testbench privacy](community-gallery.md#testbench-privacy).

### Engine selection

- The executor Profile selects the `ngspice` engine. All folders share the
  folder, edit, preparation, Run and artifact APIs.
- Device OP saves use Profile-reviewed outputs; terminal currents use the shared
  derived-IR `.probe` / series-source transformation. Explicit saves are never
  widened; unsupported acquisitions get a specific diagnostic, never a
  reconstructed threshold, gm or region.

### Shared external implementations

- Project `modelSources` resolve through the design-export inventory; each
  reachable owner and helper closure emits once after includes and sections
  expand. Folders and generated names never shadow owned definitions.
- Native Spectre model sources pass strict SPICE conversion before ngspice
  execution and never run as Spectre.
- DC/AC/PULSE/SIN/PWL clauses enter the canonical waveform contract; an
  explicit DC bias differing from the waveform's initial value refuses.
- Model dependencies merge by identity, path and digest and must match the
  Profile; corners change only prepared load tokens. Source maps keep owner ID,
  revision and offsets; converted cards navigate to native owners but are not
  reverse-editable. Receipts archive `model-sources.json`.
- Applied edits change input identity; draft-only saves keep executable bytes
  (with a warning). Model drafts never block an applied snapshot; invalid
  experiment/control drafts do. Circuit File Resource body/default edits use
  Manager's atomic Apply; interface edits refuse with owner navigation.

### Native experiment configuration

New experiments use `{ "version": 2, "environment": { "profileId": "<id>" } }`.
Without a named Profile the create takes:

1. the single Profile whose `devices` and `cellLibraries` cover every reviewed
   PDK device and standard cell bound in the Cell and its sub-Cells. Gates must
   match their library and its exact `masters` list when advertised;
2. else the single Profile covering all once its library's high-voltage DMOS
   count as qualified (SKY130 ngspice runs 16 V and 20 V devices unlisted).

Ideal blocks, the generic diode and authored models never count; a Profile
listing neither devices nor cell libraries is never default. With several or
none, Agent `simulation_folder` create refuses `SIMULATION_PROFILE_REQUIRED`
with the candidates for a hosted-run `template`; without one it makes the
author's Testbench and names them in `folder.profileCandidates`. The GUI form
mirrors this call and falls back to the SKY130 ngspice Profile identity offline.

An author's Testbench (#2110, `template: "testbench"`) has no Profile and no
configuration file; its entry is the `testbench.spice` below, which includes
`circuit.spice`, run by the user's own simulator. Authoring, saving and
exporting it need no Profile, Prepare or hosted access.

The top is always a testbench: a Cell with pins is a DUT called as `XDUT` from a
new `testbench.spice` (ports in export order, clock phase pins included, bound as
subcircuit); a Cell without pins is the testbench itself (top-level, unprefixed
nodes); `dut` wraps either.

SPICE owns parameters, analyses, acquisition, control flow and measurements.
Version 2 also leaves all environment settings except the Profile in SPICE.
Explorer hides only valid version-2 metadata without drafts. Backups keep it.

### Canvas experiment v3

[JSON Schema](experiment-v3.schema.json) defines the optional upgrade at
`input.configPath`. Validate a JSON value with `CanvasExperimentSchema.safeParse`
in `@icm/model`. For virtual paths, bindings, includes and executor checks, run
`prepareFolderExecutionInput(project, folder, capabilities)` from
`@icm/simulation-service` or Agent `prepare` on the saved folder revision.
A refusal identifies the file and field or source span. Saving remains available.

| Setting | Authority and scope |
| --- | --- |
| `testbench.entry` | Must match the folder's relative SPICE entry path. |
| `circuit.netlist`, `topCellId`, `dutInstance` | Assert the top-level binding path, Cell ID and optional child Cell Instance ID. Load the drawing once with an unconditional root `.include`. Its printed cards and UTF-16 spans identify the drawn fixture, including supplies, bias and load. |
| `circuit.parasitics.mode` | Author declaration for this circuit. `none` means explicitly absent, `embedded` means in the bound circuit, omission means `unknown`. For `external`, check a distinct saved `file`, DUT Instance ID `target` and `load` method. Both `include` and `replace` refuse until the extraction binding can be verified. |
| `environment.profileId`, `simulator` | The advertised Profile selects ngspice. The optional simulator asserts that engine. |
| `environment.models[]` | Each `id`, relative `file` and `dependencySha256` must match the saved dependency mount and Profile. Select its qualified `section` once with a root `.lib`. Omitted libraries follow native loads and [Profile defaults](simulation-execution.md#ngspice-baseline-model-library-selection). |
| `environment.temperatureC`, `solver` | Root `.temp` or `.option(s) temp` in °C. Check ngspice `.opt` aliases too. Positive option values use dimensionless `reltol`, `abstol` in A and `vntol` in V. Missing settings defer to ngspice. |
| Native `tran` or `.tran` | The first and fourth arguments request output interval and maximum internal step in seconds. Only the returned `timeSeconds` axis establishes sample spacing. It cannot establish rejected internal steps. |

- Compare expanded root cards by decimal SPICE value and library mount by
  case-insensitive section. Warn on equal declarations and reuse native cards.
  Reject contradictory or unverifiable managed settings and repeated model loads.
  Options in conditional branches or child definitions can affect the entire run.
  Their activation is unknown. Preserve imperative commands. A control write,
  symbolic value or unreported default gives no verified run-wide number.
- Prepare emits only missing settings in the read-only `canvas-experiment.inc`.
  [Run evidence](simulation-execution.md#run-metadata-v1) separates the saved
  request, resolution and observations. Generated files never become Project inputs.
  Gallery downloads retain shared v3 source in the Project. The two-file native
  export cannot carry v3 settings and reports an unsupported binding.

Before importing the [five-transistor OTA](../../apps/editor/src/examples/five-transistor-ota-sky130.icproj.json),
find **AC response (TT)** in `simulationFolders`. In `input.files`, set the
`text` of `experiment.json` to the stringified [v3 configuration](../../fixtures/netlists/native-ota-library/experiment-v3.json).
Open that Project, remove the `.lib` and `.option` lines from `run.cir`,
save and run. Keeping both
lines exercises redundancy. Changing just the native section to `ss` or
setting `.temp 50` instead of 27 must refuse. Invalid JSON values include
`{"version":3,"environment":{"profileId":"p","solver":{"abstol":0}}}` and
`{"version":3,"environment":{"profileId":"p","temperatureC":"27C"}}`.
The [OTA contract tests](../../apps/editor/src/features/simulation/browser-ngspice/experiment-v3.test.ts)
exercise both clients and a native transient.

### Runs and sweeps

- Commit edits to SPICE, the drawing or the folder's JSON before running.
  A local commit suffices. Run applies Editor drafts first. A native SPICE
  loop remains one program and one Run.
- Version 1 can save a sweep in `runPlan`. Its ordered axes select Profile
  sections, ambient temperatures, Design Variables or emitted Instance
  parameters. Each point projects onto an immutable copy. Duplicate, missing,
  ambiguous or conditional targets, unsupported corners and conflicting
  temperatures are repairable errors.
- [Execution](simulation-execution.md#run-lifecycle) owns submission, batching
  and sweep limits.

### Compatibility

[The file-format contract](project-file-format.md) converts older setups into
source folders one way, preserving IDs, text and repairable references.

- Version-1 JSON (`SimulationExperimentConfigSchema`) stays readable:
  `environment`, `runPlan`, `variables`, `outputs`, `deviceOperatingPoints`,
  `measurements`, `collection` (arrays default empty, plan nominal, collection
  `out.raw`, null meaning log-only).
- Legacy variables bind unambiguous `.param` targets; axis precedence is
  nominal, variable point, exact parameter; temperature replaces the nominal
  declaration; saved Instances are never rewritten.
- Legacy acquisitions carry `circuit: { bindingId, callPath }` (authored X names,
  case-insensitive, empty at top level); two DUT calls never share a probe.
- Helper converts only simple sidecars with a matching collector and no advanced
  intent; retired outputs are not regenerated
  ([results](simulation-results.md#historical-output-compatibility)).

## Canvas compilation

`compileNgspiceSourceSimulation` / `prepareSourceExecutionInput` consume one
snapshot and reuse electrical extraction.

- The Profile never remaps the circuit, so preview, export and simulation share
  identity, invocation, parameters and connectivity; simulation only adds
  includes, analyses and instrumentation.
- `subcircuit` bindings emit the Cell closure as definitions (authored text owns
  DUT calls and stimuli); `top-level` (at most one) emits root cards with formal
  defaults as `.param`. Neither changes `project.topDocumentId`, invents sources
  or duplicates definitions.
- Shadowing or replacing a generated Cell's topology is a preparation error;
  `alter` is authored control. Composition keeps authored bytes and native
  meaning; unknown static syntax alone never blocks execution.

### Mapped parameter edits

The printer exposes exact targets, original values, descriptors, unit
conversions and a generation digest; spans are never persisted.

- Editable: reversible dimensions/multiplicity, R/C/L values, V/I DC, AC
  magnitude/phase and full PULSE/SIN/PWL clauses (unset removes). SKY130 Code
  dimensions are µm, Canvas metres. Locked: nodes, pin order, references, device
  class, model identity, unsupported fields.
- A paste applies atomically or not at all; any locked change refuses it; stale
  digests require rereading. Definition edits affect every sharing occurrence.
  Missing optional clauses are never saved defaults.
- Drawn V/I sources own `dc`, `acMagnitude`, `acPhase`, `waveform`; phase never
  emits without magnitude. VDD/GND and labels are markers, not sources.

## Files, drafts and concurrency

- Project-folder and session File Resources share codecs, not lifetime.
- A file batch carries an expected structure revision (one history entry); range
  patches use text digests and half-open UTF-16 offsets and reject atomically.
- GUI drafts use editor undo; committed updates use Project undo. A valid Agent
  update over a dirty GUI draft marks the draft conflicted.
- Save source applies locally without a cloud request; Run, Save/Export and
  Check and Save capture the same applied state. Unapplied generated-parameter
  edits persist as `input.drafts`; preparation refuses unresolved buffers.

## Capture and result identity

- Helpers author visible `save`, `.probe`, vector and measurement commands; no
  inference from `i(m1)`, hidden sense sources or `all`.
- One Run collects at most one ASCII rawfile, its path from literal `write`
  commands (`appendwrite` for repeats); dynamic or multiple paths are diagnosed;
  none means log-only. Templates capture after each analysis; there is no hidden
  final write.
- Input identity covers authored and generated content, bindings, dependencies,
  Profile and legacy projections. Source edits make evidence stale, never
  recomputed.

## Language assistance

- One `packages/spice` catalog serves GUI and Agent; dot-cards, control,
  `.param` and B-source expressions are separate contexts; valid opaque syntax
  stays executable.
- Diagnostics carry `scope` (`authored`, `generated`, `prepared`), path, digest,
  UTF-16 offsets, line/column and an ObjectLocator when applicable; old ranges
  never apply to new text; errors block preparation, not saving.
- Evidence follows the [pinned SKY130 Profile](https://github.com/cascode-ai/analog-canvas-pdks/tree/main/processes/sky130/profile.json)
  and ngspice 46 sources (research inputs, never shipped). Recorded local
  SHA-256: manual
  `b5bc7c4f3aac00e670b01b1d1ab64ec87055a491014af1de828764bf98faf766`, source
  `a0d1699af1940b06649276dcd6ff5a566c8c0cad01b2f7b5e99dedbb4d64c19b`, docs
  `6179b56c48bbe08a7e60775b629492df6b4182acafbf1b25c2c8cd78bea13e47`.

## Testbench view

Every account authors a Cell's Testbench in the right dock, opened like
Netlist by its own toolbar toggle beside it (and Circuit › Netlist ›
Testbench…). It adds no row inside the dock: the live netlist keeps its
height budget. It needs no Profile, Prepare, Run or hosted access (#2110).

- It shows the folders bound to the Netlist entry Cell, one at a time, with a
  select only when there are several; folders of other Cells are listed in its
  empty state. File tabs appear only for several visible files.
- Specs are an outline read from the shown folder's `@spec` lines with the
  run's parser; a click reveals the line, invalid lines show the run's words.
  There is no second Spec store or editor.
- A draft applies as one Project edit on blur or Mod+Enter. If the saved text
  changed under a draft (Agent, Undo), the draft is kept and only Reload
  replaces it; nothing overwrites silently.
- Import (files, a folder, or a drop) is reviewed first: each file is new,
  replaces, unchanged, or skipped (unsafe path, binary, or a path Canvas
  writes, such as `circuit.spice`). Chosen files apply as one Project edit
  against the reviewed target and structure revision. If the revision changes,
  keep the files and selections and require a fresh review. If the target
  changes, block the import.

## Workspace interaction

- Simulation is a lazy right workspace; opening the editor loads neither Code
  nor a simulator; resizing or closing keeps drafts and runs.
- Activation, expansion, batch selection, open editors and focus are separate.
  Clicking a folder name or opening its source activates it for Run; chevrons
  only expand; menus and modifiers never retarget Run; closing tabs deletes
  nothing.
- New experiment creates a current-Cell OP starter; helpers edit text only on
  explicit action.
- Code focus owns keys, IME, paste and undo; Canvas shortcuts never fire while
  typing. Source Save and Cloud Save differ. Agent updates never open panels or
  steal focus.

## Deterministic validation

Electrical acceptance names simulator, models, corner and criteria; mocked
success qualifies nothing. The [test contract matrix](../testing/contract-matrix.md)
owns layers; [deployment](../deployment.md) owns Production verification.
