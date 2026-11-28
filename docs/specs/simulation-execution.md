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
- Model-library selection belongs to the execution environment. Stimuli are
  Testbench Instances or source text; nothing duplicates a drawn source.
  Preparation preserves the entry and file closure and never recompiles or
  inserts model directives or a terminator.
- Preparation checks external calls against the Profile's qualified names and
  verifies dependency identities, digests, mounts and sections; a mixed-process
  source runs when the Profile supplies it all. Native Spectre is converted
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
- The library is added only for decks with a semiconductor card or a Sky130
  model name outside comments; otherwise `modelLibrary: null`.

### Pinned SKY130 Profile

- `containers/ngspice/hosted-sky130-profile.json` is the single runtime contract
  (platform, version, model-tree digest, continuous mapping, corners,
  startup-policy digest, qualified scope, and `browser` WebAssembly pins).
- Qualified scope: core and LVT 1.8 V NFET/PFET, high-Vt 1.8 V PFET, 5 V
  `nfet_g5v0d10v5`/`pfet_g5v0d10v5`, `res_high_po`, `res_xhigh_po`,
  `cap_mim_m3_1`, three-terminal `pnp_05v5_W0p68L0p68` and
  `pnp_05v5_W3p40L3p40`, four-terminal `npn_05v5_W1p00L1p00`, the 5 V junction
  diodes `diode_pw2nd_05v5`/`diode_pd2nw_05v5`; corners `tt/ff/ss/fs/sf`;
  OP/DC/AC/TRAN/Noise. Excluded: the other SKY130 diodes (LVT, HVT, 11 V, ESD,
  photodiode).
- The continuous library defines each diode as `.subckt <name> a c` (area in
  µm², perimeter in µm under `scale=1.0u`), so it runs only as an `X` call. Its
  corners move only the junction capacitance. Its series resistance (981 pΩ
  over the area) leaves a DC terminal current resolved to about eps·V/RS
  (2^-17 A at 100 µm²; a leakage reads 0): the fixture compares the junction's
  own current `@d…[id]` and the AC current, which are exact.
- The NPN (`C B E S`, substrate `S`) carries unrecognized-parameter warnings on
  ngspice 46 (`dcap`, `gap1`, `gap2`, `tsky130_fd_pr__res_generic_m1`,
  `tsky130_fd_pr__res_generic_m2`, all temperature/HSPICE fields ignored by
  ngspice); the rest of the Gummel-Poon card matches hand calculations within
  0.03 % DC and 0.01 % AC at 1 MHz. Every section loads
  `parameters_res_nom.spice`, so the NPN's DC is identical across all five
  corners while junction capacitances vary (`hosted-sky130-npn-v1.json`).

#### Standard cells

- `cellLibraries` adds `sky130_fd_sc_hd.spice` (vendored with provenance in
  `containers/ngspice/cells/`, `cells` and `directive: "include"`), mounted at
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

#### In-browser execution

- Both the Simulation panel and connected MCP Agents run the pinned SKY130
  ngspice Profile in the person's browser: ngspice 46 built for WebAssembly by
  [`scripts/build-ngspice-wasm.sh`](../../scripts/build-ngspice-wasm.sh)
  (reproducible; no XSPICE, OSDI, CIDER or OpenMP) inside a Web Worker behind
  `routeNgspiceSimulationRequest`. No server, account or sign-in is required.
- Requests naming any other Profile (for example IHP SG13G2, which requires
  OSDI modules unsupported by WebAssembly) are refused explicitly with
  `simulation-profile-unavailable`, telling the caller to export the SPICE or
  Spectre netlist and run it with their own local simulator and PDK.
- The Profile's `browser` section pins the wasm SHA-256, platform
  `emscripten/wasm32` and the digest of the `/opt/sky130/continuous` subtree,
  vendored unmodified in
  `apps/editor/src/features/simulation/browser-ngspice/`; cell libraries and
  startup keep their Profile digests. The Web Worker measures what it loaded and
  runs only on a full match. Runs report `executor: "browser-wasm"` and
  `reproducibility: "pinned"`; the route checks every result against the pin.
- Each run gets a fresh module with the libraries at their runtime paths and a
  `/proc/meminfo` of 2 GiB (ngspice refuses to run without one). Cancel and the
  deadline terminate the Web Worker. The whole rawfile is returned, so
  capabilities advertise no `maxOutputBytes`. A rawfile over 192 Mi characters
  (the route's result, about twice that, must stay one V8 string) is reported
  uncollected, with the reason in the log. Logs keep the 1 MiB cap.
- Simulator and models load on the first run as content-hashed assets (HTTP and
  service-worker caches) and stay loaded in the Web Worker. Gallery Sim verdicts
  are never recorded from browser runs.

### SG13G2 Profile (local export and Owner verification)

- The [SG13G2 Profile](../../containers/ngspice/sg13g2/profile.json) names all
  13 qualified Library primitives and 37 combinational standard-cell masters,
  135 deterministic MOS/HBT/R/C corner combinations (`nominal` =
  TT/typ/typ/typ), and seeded statistical mismatch (`statistical` /
  `nominal-mismatch` with `setseed 7101`, `reset`, and `mm_ok=1`).
- Because SG13G2 relies on OSDI compiled models that do not run in the browser
  WebAssembly build, SG13G2 decks are not executed in the browser; users and
  Agents author the schematic/testbench in Canvas, export SPICE/Spectre
  netlists, and simulate locally with their own OSDI-enabled ngspice and IHP
  PDK. The Owner's local Gallery verifier (`scripts/gallery-sim-verify.mjs`)
  retains local SG13G2 execution support against a local ngspice installation.
- PSP103 native OP exposes `ide` as `id`, `vgs` and `vds` (polarity-normalized
  model quantities, including PMOS); derivative fields are unavailable, and the
  current Helper refuses hierarchical PSP PMOS drain current rather than
  presenting normalized `ide` as signed terminal current.

## Run metadata V1

[SimulationRunMetadata](../../packages/spice-run/src/contract.ts) owns the fields;
[metadata validation](../../packages/spice-run/src/metadata.ts) owns integrity.

- `inputRevision` is opaque freshness state.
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

| Limit            | Value                        | Enforcement                                       |
| ---------------- | ---------------------------- | ------------------------------------------------- |
| Deck size        | 2 MiB                        | `413 deck-too-large`                              |
| Simulator logs   | 1 MiB per run, independently | split between stdout and stderr; truncation noted |
| Default deadline | 30 s                         | when the caller names none                        |
| Maximum deadline | 120 s                        | longer requests clamped                           |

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
- The service exposes `prepare`, `start`, `read`, `cancel`, `export`. `start`
  runs exactly the prepared digest; run ids are bound to their session or
  Project owner. Unavailable evidence reads as lost; lost runs never rerun.
- Batches (`prepare-batch`, `start-batch`, `read-batch`, `cancel-batch`) freeze
  1–16 members at one structure revision and run them sequentially as ordinary
  Runs; failures do not stop later members; cancel stops the active one and marks
  queued ones cancelled; `start-batch` follows request-ID idempotency.
- `prepare-sweep` expands corner, temperature, Design Variable (stable
  Setup-local ID fanned to all bindings) and exact Instance-parameter axes into
  the same 1–16 batch of immutable projections ([simulation](simulation.md#runs-and-sweeps)).
  An ngspice corner changes only the Profile dependency's `.lib` section.

## Resources and presentation

### Agent resource implementation

- `packages/simulation-service` owns lifecycle and codecs; `SimulationFiles` is
  exposed through the File Resource; adapters never compile decks.
- `prepare` takes a saved folder (requires `expectedStructureRevision`) or a raw
  workspace and publishes SHA-256-addressed input artifacts before execution;
  input/runtime disagreement is repairable.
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
  vendored WebAssembly on RC decks through `routeNgspiceSimulationRequest`,
  verify the `browser` SHA-256 pins, and confirm refusal of non-browser
  Profiles such as IHP SG13G2.
- [Ngspice model tests](../../.github/workflows/ngspice-tests.yml) run manual
  local ngspice pin-order and Profile contract checks.
