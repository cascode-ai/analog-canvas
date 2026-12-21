# Simulation Execution and Resources

Status: accepted

Owners: `packages/simulation-service`, `packages/spice-run`,
`containers/ngspice`,
`apps/editor/src/features/simulation`, `apps/editor/dev/local-simulation*`

[Setup and compilation](simulation.md) owns authored inputs;
[numeric results](simulation-results.md) owns their interpretation.

## Ownership boundary

- Netlist compiles source intent and Canvas bindings; the service's preparation
  module resolves capabilities and immutable input identity. `SimulationService`
  owns preparation and presentation; its `Executor` is the execution port shared
  by the Simulation panel and connected MCP Agents.
- Production hosts no simulator. Both the Simulation panel and connected Agents
  run through the in-browser ngspice 46 WebAssembly executor
  (`createBrowserNgspiceExecutor`, backed by `routeNgspiceSimulationRequest` in
  `packages/simulation-service/src/ngspice-route.ts`). Legacy Worker endpoints
  (`/api/simulate`, `/api/simulation/*`, `POST /api/gallery/simulation-checks`)
  return `410 hosted-simulation-retired`.
- Gallery [local simulation checks](community-gallery.md#simulation-checks)
  drive `routeNgspiceSimulationRequest` in-process from the Owner's machine with
  a local ngspice runner (`executor: "local-host"`, `observed`) and judge
  folders with `judgeSimulationCheckFolder`.
- Preparation resolves reachable calls in their ngspice scope and checks a
  bound Instance's library master, calling convention and ordered terminals.
  A Project or experiment declaration can supply its own implementation.
  Conflicting declarations, unavailable dependencies and missing startup OSDI
  modules identify the affected call or declaration.
- The prepared copy retains the selected Instances and their actual parameter
  tokens. The Profile supplies library mounts by ID and digest and supplies the
  selected native section. A mixed-process design requires every called
  library. Stimuli and analyses come from the experiment.
- The executor's `model-runtime` extension supplies full capabilities with
  the simulator build, model package, OSDI inventory and numerical reference cases.
  Clients also accepting `model-availability` can distinguish missing wrappers,
  wrappers outside every offered section and unavailable device-specific OSDI
  modules. Local declarations resolve before these Profile checks.
  An authored continuous MIM call with `mf` stays unchanged and receives
  a spelling warning. Conflicting `mf` and `mult` block preparation.
  Preparation archives `model-qualification.json` with the mounted packages
  and sections. A reference applies to its master, executor, analysis and
  corner under the recorded fixture conditions and tolerance. Other combinations
  can run as unverified trials. Each device uses the section of its own
  mounted package. The run receipt records the observed environment.
- Each executor implements its simulator ABI, OSDI module loading, startup
  commands and rawfile collection. Profiles declare the required packages,
  modules and sections. Device-specific operating-point vectors require support
  from the simulator model and the result adapter.
- Native Spectre is converted
  ([simulation](simulation.md#shared-external-implementations)), never run as
  Spectre. Non-blocking ngspice preparation advisories also warn without
  rewriting input when `.ac` runs on a deck using SPICE3 `SW` switches
  (ngspice-46 `SWacLoad` zeros small-signal switch conductance) or when metric
  device `W`/`L` dimensions fall below 0.1 nm under SKY130 `.option scale=1.0u`
  (or an explicit sub-millimetre `.option scale`).
- The development `/api/simulate` endpoint (`ICM_SIMULATION_URL`) has no
  default binary or models and probes nothing; without that executor capabilities
  report `configured: false` and runs return `simulation-not-configured`, a
  development configuration condition, not a circuit failure. Browser-test builds
  disable the in-browser executor (`VITE_ICM_BROWSER_SIMULATION=disabled`) so
  Playwright specs can script `/api/simulate` deterministically.
- Reads return bounded receipts; full `result.json`/`specs.json` stay File
  artifacts. Freshness is cached per structure revision and folder ID. Session
  results are not saved in the Project. Lost responses never re-execute. Agents
  get raw series; the product derives no charts or summaries.

## Ngspice baseline model-library selection

```ts
type ModelLibrarySelection =
  | { directive: "include"; path: string }
  | { directive: "lib"; path: string; section: string };
```

- The directive is explicit, never inferred; paths are quoted without quotes or
  line breaks; a section is one SPICE token. Violations are
  `simulation-environment-invalid`. A sectioned library is never `.include`d (it
  would expand every corner).
- Pinned SKY130 uses the **continuous** library's `tt` section
  (`.lib "/opt/sky130/continuous/sky130.lib.spice" tt`); binned models cap width
  at 100 µm and are not default.
- For structured browser decks, a semiconductor card, SKY130 model name, or
  call to a qualified Profile device triggers the model library. Raw runs use
  their prepared library directives.

### Device inventory

- `pnpm pdk:coverage [master ...]` lists each installed [process package](process-packages.md) wrapper
  by library and master after `pnpm --filter @icm/netlist... build`. Each row
  identifies the pinned dependency, shipped declarations and formal pin order,
  reachability in each Profile section, missing OSDI files or startup loads,
  ordered pin aliases, symbol and parameter mapping, Profile admission,
  browser measurements and archived native experiments. Archived rows give
  the circuit's masters and analyses together, and the measured observables
  at each corner. `parameterSource` names the file reviewed for the binding.
  `declarations` records the matching `.subckt` or `.param` tokens with
  source locations. A body declaration alone cannot establish that a caller
  can override it. `nativeDefault` requires a matching reviewed literal.
  Other registered values stay labelled `registeredTargetDefault`.
  The inventory is the union of shipped top-level wrappers, reviewed bindings
  and Profile entries. It includes helpers and excludes unregistered upstream
  devices. Reachability alone does not establish execution or numerical accuracy.
  Conditions outside the listed evidence are unverified. Standard cells use their
  Profile's cell-library inventory.

### Pinned SKY130 Profile

- [The SKY130 Profile](https://github.com/cascode-ai/analog-canvas-pdks/tree/main/processes/sky130/profile.json) is the single runtime contract
  (platform, version, model-tree digest, continuous mapping, corners,
  startup-policy digest, qualified scope, and `browser` WebAssembly pins).
- Executable model inventory: core and LVT 1.8 V NFET/PFET, high-Vt 1.8 V PFET, 5 V
  `nfet_g5v0d10v5`/`pfet_g5v0d10v5`, `res_high_po`, `res_xhigh_po`,
  `cap_mim_m3_1` and `cap_mim_m3_2`, three-terminal `pnp_05v5_W0p68L0p68` and
  `pnp_05v5_W3p40L3p40`, four-terminal `npn_05v5_W1p00L1p00`, the 5 V junction
  diodes `diode_pw2nd_05v5`/`diode_pd2nw_05v5`; corners `tt/ff/ss/fs/sf`;
  OP/DC/AC/TRAN/Noise. Excluded: the other SKY130 diodes (LVT, HVT, 11 V, ESD,
  photodiode).
- The continuous library defines each diode as `.subckt <name> a c` (area in
  µm², perimeter in µm under `scale=1.0u`), so it runs only as an `X` call. Its
  corners move only the junction capacitance. Series resistance is 981 pΩ
  for pw2nd and 600 pΩ for pd2nw, divided by area in µm². Terminal-current
  cancellation can hide leakage and corrupt AC conductance. Compare
  [junction current and susceptance](https://github.com/cascode-ai/analog-canvas-pdks/tree/main/processes/sky130/qualification/netlists/sky130-passives/testbench.spice)
  using `@d…[id]` at OP and the imaginary AC current under unit drive.
- The SKY130 WASM [parser patch](../../scripts/ngspice-46-musl-strtod.patch)
  preserves ngspice's warning for unknown parameter names when musl signals
  `EINVAL` without consuming a number. Numeric range errors remain fatal.
  Raw `nfet_20v0`, `nfet_20v0_nvt` and `pfet_20v0` calls need the fixed
  channel dimensions emitted by Canvas. Their wrapper defaults fail model
  selection. These devices remain outside the qualified Profile.
- The continuous PNP wrappers tie the internal substrate to C. Use C/B/E
  even though the upstream primitive declarations expose S. Bipolar DC and
  short-circuit AC current gain evidence covers only the combinations in the
  [SKY130](https://github.com/cascode-ai/analog-canvas-pdks/tree/main/processes/sky130/qualification/netlists/sky130-bipolar/expected.csv) and
  [SG13G2](https://github.com/cascode-ai/analog-canvas-pdks/tree/main/processes/sg13g2/qualification/netlists/sg13g2-bipolar/expected.csv) reference tables.
  Currents enter the device. The collector voltage is fixed and the emitter
  is grounded. Gain is the signed or complex ratio Ic/Ib.
- The NPN (`C B E S`, substrate `S`) carries unrecognized-parameter warnings on
  ngspice 46 (`dcap`, `gap1`, `gap2`, `tsky130_fd_pr__res_generic_m1`,
  `tsky130_fd_pr__res_generic_m2`, all temperature/HSPICE fields ignored by
  ngspice); the rest of the Gummel-Poon card matches hand calculations within
  0.03 % DC and 0.01 % AC at 1 MHz. At VCE = 2 V and VBE = 0.8 V,
  the NPN operating-point currents in `hosted-sky130-npn-v1.json` agree
  across all five corners while junction capacitances vary.

#### Standard cells

- `cellLibraries` adds `sky130_fd_sc_hd.spice` (vendored with provenance in
  the SKY130 package, `cells` and `directive: "include"`), mounted at
  `/opt/sky130-cells/` outside the measured primitive model tree so the
  fingerprint stays the primitive library's.
- Capabilities add `cellLibraries` only when the request's `accepts` lists
  `"cell-libraries"`, limited to what the runner reports. A library with a
  qualified subset of masters also requires `"cell-masters"` in the request.
- Preparation loads a cell library after the model `.lib` when the source calls
  its gates. Errors: `STANDARD_CELL_LIBRARY_UNAVAILABLE`,
  `STANDARD_CELL_UNSUPPORTED` (wrong pin order or no Library gate),
  `MODEL_IMPLEMENTATION_MISSING` (bodiless definition outside the reviewed set
  without a model source).
- Cells use `scale=1.0u`; only Library-gate cells are reviewed; flip-flops and
  latches need `special_*` models the continuous library lacks.

### In-browser execution

- The Simulation panel and connected MCP Agents share the installed
  ngspice WebAssembly Profiles. An unadvertised Profile returns
  `simulation-profile-unavailable` with local export guidance.
- A Profile's `browser` section pins the simulator and model files for
  `emscripten/wasm32`. The Worker verifies the simulator, model files, cell
  libraries and startup before execution. A run reports `browser-wasm` and
  `pinned` after verification. The route checks the receipt against the pin.
- SKY130 uses the continuous model subtree and the
  [batch build](../../scripts/build-ngspice-wasm.sh). SG13G2 uses the
  [OSDI build](../../scripts/build-sg13g2-wasm.sh) and precompiled WebAssembly
  models at the Profile's runtime paths. The SG13G2 Worker starts on first use.
- Each run gets a fresh module with the libraries at their runtime paths and a
  `/proc/meminfo` of 2 GiB (ngspice refuses to run without one). Cancel and the
  deadline terminate the Web Worker. The whole rawfile is returned, so
  capabilities advertise no `maxOutputBytes`. A rawfile over 192 Mi characters
  (the route's result, about twice that, must stay one V8 string) is reported
  uncollected, with the reason in the log. Logs keep the 1 MiB cap.
- Simulator and models load on the first run as content-hashed assets (HTTP and
  service-worker caches) and stay loaded in the Web Worker. Gallery Sim verdicts
  are never recorded from browser runs.

### GF180MCU Profile

- The [browser Profile](https://github.com/cascode-ai/analog-canvas-pdks/tree/main/processes/gf180mcu/profile.json) uses
  [unmodified GF180MCU primitive cards](https://github.com/fossi-foundation/globalfoundries-pdk-libs-gf180mcu_fd_pr/tree/84d7b62dc6fb5809ba8db99e76f70d49a7488981/models/ngspice)
  and the built-in ngspice 46 engine. The [entry file](https://github.com/cascode-ai/analog-canvas-pdks/tree/main/processes/gf180mcu/models/gf180mcu.lib.spice)
  loads the deterministic switches and one section per family. Unselected
  families use their nominal sections. The native resistor section loads
  eFuse once, including when the Profile's `efuse` section selects
  `res_typical`. Global variation and mismatch stay off.
- Verify [signed MOS current and transconductance](https://github.com/cascode-ai/analog-canvas-pdks/tree/main/processes/gf180mcu/qualification/netlists/gf180mcu/mos.sp),
  [poly resistance and substrate current](https://github.com/cascode-ai/analog-canvas-pdks/tree/main/processes/gf180mcu/qualification/netlists/gf180mcu/poly.sp) and
  the [loaded inverter](https://github.com/cascode-ai/analog-canvas-pdks/tree/main/processes/gf180mcu/qualification/netlists/gf180mcu/inverter.sp) separately.
  Only the stated biases, temperatures, frequencies, sweeps and sections
  establish references. Other reachable wrappers remain unqualified.

### SG13G2 Profile

- The [SG13G2 Profile](https://github.com/cascode-ai/analog-canvas-pdks/tree/main/processes/sg13g2/profile.json) names the
  admitted primitive and combinational standard-cell masters,
  135 deterministic MOS/HBT/R/C corner combinations (`nominal` =
  TT/typ/typ/typ), and seeded statistical mismatch (`statistical` /
  `nominal-mismatch` with `setseed 7101`, `reset`, and `mm_ok=1`).
- Preparation reports missing wrapper-specific OSDI modules at the call.
  The browser bundle lacks `mosvar` for `sg13_hv_svaricap` and the corresponding
  compact models for `cap_cmomf` and `cap_cmomi`. They stay outside the admitted
  list. Unrelated calls use only the Profile's startup requirements.
- The Owner's local Gallery verifier uses an OSDI-enabled local ngspice
  installation and the local Profile assets.
- PSP103 native OP exposes `ide` as `id`, `vgs` and `vds` (polarity-normalized
  model quantities, including PMOS); derivative fields are unavailable, and the
  current Helper refuses hierarchical PSP PMOS drain current rather than
  presenting normalized `ide` as signed terminal current.

## Run record V1

- Simulation `record` requires `simulation.run` and one accessible terminal
  `runId`. The [wire contract](../../packages/simulation-service/src/contract.ts)
  and [examples](../agent/simulation-result-handoff.md#read-a-run) cover MCP and
  HTTP. Pending Runs return `RUN_PENDING`. Lost access returns `RUN_STATE_LOST`.
- `record` uses only the Run and its captured evidence. `current` uses the
  live freshness and limit proof below or is null after reconnect.
  `format: "run.json"` serializes only the record. Neither path retries
  execution, collection or storage. Existing `export` can retry publication.
- The record is at most 48 KiB of UTF-8 JSON. The optional live reassessment
  has a separate 12 KiB budget. Omitted fields and counts identify partial
  views. Read the paged catalog and referenced files for larger data.
  Read at most 512 KiB per metadata artifact and check its identity and hash.
  Missing, invalid or mismatched evidence stays unknown. Never read waveform
  bodies, full logs or drawings for the record.
- `experiment-resolution.json` holds the saved configuration version, entry,
  bindings and preparation facts. Sweep points use zero-based indices.
  The evidence manifest retains input digests and bounded diagnostics for
  history. Existing archives stay in place with their original coverage.

## Run metadata V1

[SimulationRunMetadata](../../packages/spice-run/src/contract.ts) owns the fields;
[metadata validation](../../packages/spice-run/src/metadata.ts) owns integrity.

- In the [v3 experiment](simulation.md#canvas-experiment-v3) resolution,
  `declared` holds the saved settings.
  Sibling fields describe the compiled fixture, selected Profile, dependency
  digests, sections and nominal controls. Locations use `path#field` with
  zero-based array indices, one-based SPICE line numbers or a named default.
  Null settings are unknown. Use `result.json` for observed samples and
  `metadata.environment.models.contentSha256` for the runtime model tree.
  It can differ from the declared dependency digest. Use `specs.json` for
  measured values and judgments. A missing observation supports no claim.
- `inputRevision` is opaque freshness state. Live Project run reads may return
  a separate `reassessment` for revised numeric limits. Replacing those
  annotations with their captured lines must restore the original input
  revision, with the same names, units and available measurements. Keep
  the captured verdict unchanged. Rerun on other changes or missing proof.
- `netlistSha256` covers the drawn circuit as sent (generated files joined by
  newlines in compile order), or the empty netlist when there is none or when an
  input exceeds its budget. `testbenchSha256` covers the authored testbench
  files as sent (joined by newlines in compile order, falling back to the
  executed entry when an input exceeds its budget) and `deckSha256` covers the
  executed entry. `catalog.files` holds every other file's SHA-256.
- The browser executor reports `pinned` only after matching the Profile's
  `browser` section; local runs report `observed`; nothing is fabricated.
  Metadata is provenance, not correctness.

## Local and browser execution limits

| Limit                  | Value                        | Enforcement                                       |
| ---------------------- | ---------------------------- | ------------------------------------------------- |
| Deck size              | 2 MiB                        | `413 deck-too-large`                              |
| Simulator logs         | 1 MiB per run, independently | split between stdout and stderr; truncation noted |
| Default deadline       | 60 s                         | when the caller leaves the deadline unset         |
| Browser SG13G2 default | 30 minutes                   | when the caller leaves the deadline unset         |
| Requested deadline     | Up to 120 s                  | longer explicit requests clamped                  |

- `.spiceinit` (`containers/ngspice/hosted.spiceinit`) sets `filetype=ascii`;
  deck text is never modified.
- Stderr is never acceptance; the route re-derives `rawfileRequested` and
  rejects disagreement.

## Run lifecycle

- Capabilities read qualified `analyses` from the Profile, report
  `parsedAnalyses` separately and advertise `maxOutputBytes` when bounded; an
  estimated rawfile over it warns, in MB, that the file is cut there, but never
  blocks. An executor without a limit (such as browser WASM) advertises none and
  gets no warning.
- `run` and `prepare` capture a saved Project folder at
  `expectedStructureRevision` or a session workspace at `expectedRevision`.
  Save electrical settings in the [source](simulation.md#runs-and-sweeps).
  Reject request overrides including `source.variant` before submission.
  Request IDs, wait bounds, cancellation and timeouts remain execution controls.
- `start` runs the frozen preparation identified by ID and digest, even after
  later edits. Run IDs belong to the session or Project owner. Unavailable
  evidence reads as lost. Lost runs never rerun.
- `prepare-batch` freezes 1–16 folder items from one Project snapshot.
  A folder with a saved sweep requires `prepare-sweep`, including when selected
  for an ordinary Run or Batch. Supply its folder ID and structure revision.
  Optional `axes` must match the complete saved plan in order. Expand only
  saved axes, up to 16 points. An ngspice corner changes only the Profile
  dependency's `.lib` section.
- `start-batch` is idempotent by request ID and payload. Members run
  sequentially, continuing after failure. `cancel-batch` stops the active
  member and cancels queued ones. `read-batch` retains each folder ID,
  point coordinates for sweeps, prepared digest and input revision with
  the member's outcome and available Run ID.

## Resources and presentation

### Agent resource implementation

- `packages/simulation-service` owns lifecycle and codecs; `SimulationFiles` is
  exposed through the File Resource; adapters never compile decks.
- `prepare` publishes SHA-256-addressed input artifacts before execution.
  Input/runtime disagreement is repairable.
- `start` is idempotent by request ID and payload (a changed payload is
  rejected). `read` returns running/cancelling/finished/cancelled/lost; late
  success is never relabelled cancelled. `cancel` needs a private run token never
  exposed; cancel-before-admission is remembered for the maximum run window.
  Refusals keep their Problem; partial results of a failed analysis stay
  readable.
- Both GUI and connected Agent sessions run locally in the browser: 15-minute
  File Resource retention, one active run per session, eight raw workspaces
  (24 files / 1 MiB each); revoking an Agent session cancels and clears its
  session state without cancelling a human run.
- Export returns File Resource references; large reads omit arrays and set
  `resultPreview`; files read by UTF-16 `offset`/`maxChars` with `nextOffset`;
  MCP local export assembles and verifies the complete file. Storage-capacity
  failures keep evidence and return an explicit error.
- Each completed run publishes `evidence-manifest.json` (run, prepared digest,
  revision, environment, probe mapping, every artifact's name, size and hash).

### Results

- A `singular matrix` notice fails the run, unless ngspice then reports a
  completed stepping or start-up transient and nothing else failed: that run
  completes, with a warning naming the node the circuit leaves open at DC.
- The workspace offers Specs and Console; Plot, Compare, OP views and
  result-to-Canvas are retired (`simulation-plot` export returns
  `SIMULATION_PLOT_RETIRED`).
- `* @spec` comments ([Spec annotations](../agent/simulation-specs.md)) judge
  native `meas` values from captured source only; `outputData.specs`,
  `specs.json` and `specs.csv` agree. Missing measurements or incomplete runs
  never Pass; unruled metrics are unconstrained; edits mark reports stale.
- New runs produce `out.raw` plus `<analysis>-<record-index>.csv` per analysis;
  `result.json` owns the numbers; legacy output arrays stay empty and legacy
  artifacts are not generated (archived ones stay readable).
- Follow [evidence storage](simulation-evidence-storage.md#browser-admission)
  for browser archive capacity and retention. Opening an archive reads the
  saved result without rerunning it.
- Problems use `{code,message,stage,recovery,diagnostics?}` and never end the
  Agent session.

## Validation

- Rawfile/result tests use ngspice-generated divider, RC and resistor Noise
  fixtures with closed-form expectations. The browser executor's tests run the
  pinned WebAssembly on SKY130 RC and SG13G2 MOS decks through the shared
  route and check refusal of unadvertised Profiles.
- [Ngspice model tests](../../.github/workflows/ngspice-tests.yml) run manual
  local ngspice pin-order and Profile contract checks.
