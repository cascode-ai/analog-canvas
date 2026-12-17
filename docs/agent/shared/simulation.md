# Shared simulation workflow

[Spec and raw-output rules](../simulation-specs.md) own measurements,
acceptance annotations, verdicts and result files;
[result handoff](../simulation-result-handoff.md) owns browser visibility,
retention and export. Never claim a result was saved merely because a run
started or the source Project was exported.

Use the connected browser's advertised Profiles for ngspice runs. When a Profile is unavailable, select an advertised Profile
that fits the circuit or export a Testbench (`simulation_folder` with
`template:"testbench"`, then `simulation_edit`) and netlist for local execution.

## Select the actual engine

Read the returned Profile and source language; config version alone does not
identify a simulator. ngspice uses SPICE source (`.param`, `.temp`, `meas`,
`let`, `.control` blocks) and explicit rawfile collection. Never convert
silently.

For config version 2, author analysis, saving and measurement in SPICE source;
collection does not replace authored output. Version 1's JSON
output/measurement/device-OP helpers are legacy-only; read the returned config
version and schema before choosing a helper. Helpers are optional, never an
execution prerequisite or a limit on authorized source edits.

## Folders, runs and results

Results the human should see need a `project-folder` source: create it with
`upsert_simulation_folder` in `transact.structureEdits` (MCP
`simulation_folder`) and save setup v4 files through File `simulation-input`
`update` with a `project-folder` owner (MCP `simulation_edit`), each at the
current structure revision. A local edit suffices. To migrate from
`source.variant`, write `.param`, `.temp`, `.lib` and solver options in SPICE,
change drawn values with a Circuit edit or mapped `circuitEdits`, and save
Profile settings in the configuration. Use the returned revision. Keep a
test copy when the original must stay intact.

Submit `run`, then `read` to completion. Use `prepare` and `start` to inspect
or reuse frozen input. For a saved version-1 sweep use `prepare-sweep` with
`folderId` and `expectedStructureRevision`. Older clients requiring `axes`
must echo the saved `runPlan.axes` exactly. For native SPICE save a loop or
use `prepare-batch` with separately saved folders. Never invent
Profiles, analyses, output IDs or revisions. Preparation is not execution and
a started run is not a result. A session runs one simulation at a time
(`capabilities` `maxActiveRuns`): serialize starts or use a sequential Batch.

Treat analyses independently: one failed analysis or measurement does not
invalidate completed data, and a failed run outcome does not mean empty
results. Run reads are sample-free: `resultPreview` means file-backed details;
`run.details` gives execution, collection, Spec and diagnostic counts when
known (missing counts on a restored run mean unknown). Complete diagnostics
and samples are in registered files; real truncation is reported separately.
`catalog` lists datasets, units and representations; page a large one with
`section:"files"|"datasets"`, `offset`/`limit` until `page.nextOffset` is null
(a section page omits other sections and signalTargets). `capabilities` takes
`detail:"summary"` and `profileId`; `discovery.fullRequest` gets complete model
facts (HTTP defaults to full, MCP to summary). `export` retries evidence
publication after a storage failure and never reruns.

## Native ngspice capture

`save` selects vectors, `print` writes log text, `write` creates the rawfile the
collector reads. Save device parameters explicitly before an OP or DC sweep to
get one value per point; `save all` does not include internal device
parameters. Adapt to verified names (`V1` is an example):

```spice
.control
set filetype=ascii
set appendwrite
save all
* Add verified internal device vectors to save before dc.
dc V1 0 1.8 0.005
write out.raw all
.endc
```

Write after each analysis to collect; the collector takes one literal relative
path, with appendwrite for several plots. A log-only task needs no write. The
executor inserts no capture commands. A preparation's device/vector mapping is
discovery; the collected signals show what was saved.

Compute derived metrics in native code or scripts and state formula, units and
validity: VGS − VTH is not vgsteff; gm/(2π·Cgg) is a quasi-static fT estimate
that depends on the model's Cgg. Never silently take absolute values, drop
points or merge axes by row index.
