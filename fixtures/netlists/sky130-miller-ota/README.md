# Reuse an AC Testbench on a different SKY130 OTA

Use the [released Canvas MCP tools](../../../docs/agent/mcp-quickstart.md) in a
fresh editor. You need Project import/download, circuit edits and simulation.
Download these two public inputs to the MCP host. No checkout or helper is required.

- [A · Five-Transistor OTA](https://raw.githubusercontent.com/cascode-ai/analog-canvas/da97ba8b122e1f95531c5e58929d09127cce4dff/apps/editor/src/examples/five-transistor-ota-sky130.icproj.json) supplies the bundled design (five signal-core devices plus bias replica) and its saved `AC response (TT)` Testbench, folder `simulation-setup-ota-ac-tt`. File SHA-256 `c9e0908b9efd2faab631038c821c36fee481e78cda3699ae12a0fba256e3b3b9`.
- [B · miller-ota.spi](miller-ota.spi) supplies this example's two-stage design and target fixture. Save the raw file. SHA-256 `6fb4b02d12c78d91c12f0d7cb69bb8a2ea45d3d83d76da94768fa39fc81ad386`.

Record B as the circuit source and A as the test source, specifying which lines you borrowed.
These are repository sources under the [project terms](../../../docs/licensing.md).
For a Gallery source, [check the exact revision and sharing choice](../../../docs/specs/community-gallery.md#testbench-privacy)
before copying. Keep private tests and model bytes out. Local files cannot
establish Gallery credit.

## Establish A

1. Call `import_file` with `{"action":"stage-project","path":"<absolute A file>"}`
   then `{"action":"open","candidateId":"<candidate.candidateId>"}`.
   After each open, call `get_context({"refresh":true})`. Check the workspace ID
   before editing. Two copies can have the same Project ID. Pass your `taskRef`
   throughout if you used `open_canvas`.
2. Read `project_code` with `{"action":"read"}`. Keep `expectedProjectDigest`
   and the Cell revisions. Use `simulation_folder` with `{"action":"list"}`
   then `{"action":"get","folderId":"simulation-setup-ota-ac-tt"}`.
   Keep the whole input, including the top-level `circuit.spice` binding and
   the pinned `sky130A-continuous` dependency at `models/sky130.lib.spice`.
   Read `netlist_code` with `{"action":"read","documentId":"document-ota-5t-testbench"}`.
3. Read both `run.cir` and `experiment.json` via `simulation_source`, changing
   only `path` in this call. Save the two `meas ac` lines.

```json
{
  "request": {
    "operation": "read",
    "owner": {
      "kind": "project-folder",
      "folderId": "simulation-setup-ota-ac-tt"
    },
    "path": "run.cir",
    "detail": "text"
  }
}
```

[Run and inspect](#run-and-inspect) A. Expect TT, 27 °C, 1.8 V, 15 µA
reference current, 1 pF and `ac dec 40 1 1G`. Check against the
[matched native reference](https://github.com/cascode-ai/analog-canvas/issues/3056#issuecomment-7760930187)
within 0.1 dB of 41.59247 dB at 1 kHz and 1% of 36.42093 MHz at the first
falling 0 dB crossing. Resolve any discrepancy in model, sizing, load, drive
or sweep first. These tolerances apply only to A. Its two measurements have
no authored Spec.

## Copy the whole test

1. Stage and open A again in a **different workspace**. This copies the
   drawing, sources, load, files, binding and model reference together.
   Use only the AC folder here. Replacing the DUT affects all callers in this copy.
2. Stage B with `import_file` and
   `{"action":"stage-spice","rootPath":"<absolute B directory>","entryPath":"miller-ota.spi"}`.
   Find `miller_ota` in `candidate.documents`. Inspect that Cell with
   `{"action":"inspect","candidateId":"<id>","documentId":"<B Cell id>"}`.
3. Check the exported call order `vdd vss ibias vinn vinp vout`. Drive B's
   diode-connected NMOS reference from VDD, hold both inputs at 0.9 V DC,
   excite `vinp` with AC 1 and probe the single-ended `vout`. The extra
   common-source stage inverts, so the driven input goes to the first-stage
   branch feeding XGAIN. RZ and CC belong inside B. Leave CL outside.
4. Use `import_file` below with the **copy's** current revisions (shown for
   the pinned input). Replacing the body retains the connected interface.
   For a different port set, design the wiring explicitly. Stop on conflicting
   model declarations and inspect their terminals, units and defaults.

```json
{
  "action": "import-cell",
  "candidateId": "<id>",
  "sourceDocumentId": "<B Cell id>",
  "targetDocumentId": "document-ota-5t",
  "mode": "replace-body",
  "expectedStructureRevision": 85,
  "expectedRevision": 162
}
```

5. Preview `advanced_transact` with
   `{"dryRun":true,"command":{"kind":"rename-cell","id":"document-ota-5t","name":"miller_ota"}}`.
   Check success, repeat with `dryRun:false`, then reread the top netlist
   and AC folder. Require unchanged folder input. Save a new file with
   `export_file({"artifact":"project","outputPath":"<unused absolute .icproj.json path>"})`.
   [Run and inspect](#run-and-inspect) the AC folder at its new revision.
   Look for `XDUT vdd 0 ibias vinn vinp vout miller_ota`, 15 µA and 1 pF.

## Borrow only the two measurements

1. Stage B again and **open** the candidate this time. Find the pinless
   top Cell with `XAMP`. Create B's own AC starter with `simulation_folder`:

```json
{
  "action": "create",
  "name": "Miller target",
  "folderId": "miller-ac",
  "rootDocumentId": "<top Cell id>",
  "profileId": "sky130-core-continuous-ngspice46-v1",
  "template": "ac"
}
```

2. Export this original B to a new Project file. Stage and open that file
   as a separate copy. Record its `project_code` documents, top netlist and
   folder input. Read `run.cir` as above with folder ID `miller-ac`.
   B drives `drive_p` with AC 1 V against an AC-grounded input, so the
   output dB reading still gives gain. Change only `vdb(vout)` to
   `vdb(sense)` in the two lines from A. Keep B's 20 points per decade,
   Profile defaults, configuration and local origin record.
3. Send this `simulation_edit` using the read's revision and text digest.
   The example shows revision 1. Require `update.changed` and keep
   `source.revision`. On conflict reread and reconcile before retrying.

```json
{
  "request": {
    "operation": "update",
    "owner": { "kind": "project-folder", "folderId": "miller-ac" },
    "expectedRevision": 1,
    "replacements": [
      {
        "path": "run.cir",
        "textDigest": "<B textDigest>",
        "oldText": "write out.raw",
        "newText": "meas ac measure_ac_gain_1k find vdb(sense) at=1k\nmeas ac measure_ac_ugf when vdb(sense)=0 fall=1\nwrite out.raw"
      }
    ]
  }
}
```

4. Reread the copy. Require identical drawings and top netlist and only
   the two inserted lines in the folder. Export to another new file.
   [Run and inspect](#run-and-inspect) `miller-ac`. Look for
   `XAMP supply 0 ref drive_m drive_p sense miller_ota`, 0.95 V common mode,
   22 µA and 2 pF. The conditions differ from the full copy.

## Run and inspect

Copying and editing never start a run, publish or install a model. For each
requested run use [simulation_run](../../../docs/agent/mcp/simulation-reference.md#prepare-and-start)
in order, checking every reply. Substitute the saved folder ID and latest
`simulation_source.revision` or `simulation_edit` receipt for the example values.

```json
{
  "request": {
    "operation": "prepare",
    "source": {
      "kind": "project-folder",
      "folderId": "miller-ac",
      "expectedStructureRevision": 2
    }
  },
  "detail": "full"
}
```

```json
{
  "request": {
    "operation": "start",
    "preparedId": "<prepared.id>",
    "digest": "<prepared.digest>"
  },
  "waitMs": 20000,
  "detail": "full"
}
```

```json
{
  "request": { "operation": "read", "runId": "<run.id>" },
  "waitMs": 20000,
  "detail": "full"
}
```

Wait with `read`. Require completed execution and complete collection.
Use `simulation_data` with
`{"request":{"operation":"artifact","artifactId":"<id from run.artifacts>"}}`
for `circuit.spice`, `executed.cir`, `specs.json` and `evidence-manifest.json`.
Check the run ID, prepared digest, model and simulator, actual call **and**
the called subcircuit. Both B runs must contain `XGAIN vout stage vdd vdd`,
`CC comp vout 1.2p` and the mirrored sink. Check both numeric readings and
their source lines. Missing values and unconstrained readings cannot establish
a passing Spec. Keep local evidence separately from the exported Project.

## Check failure and recovery in a disposable copy

- Resubmit the edit with its old revision. Expect `PROJECT_REVISION_CONFLICT`.
  Clone `miller-ac` with `simulation_folder` using the existing name
  `Miller target`. Expect `EDIT_PRECONDITION`. Compare the Project digest
  before and after both refusals.
- Clone with a fresh ID and name. Get the clone and use `simulation_folder`
  action `update` with its complete input, changing just the binding's
  `documentId` to `missing-cell`. Save, then Prepare. Expect `MISSING_ROOT_CELL`.
  Restore the binding and add `.lib "models/unavailable.lib.spice" tt` before
  the include. Prepare reports `SIMULATION_FILE_MISSING`. Restore the original
  input and Prepare again. Check `simulation_results` history for no new run.
- Return to the original A and B workspaces through `project_cells` and
  compare each `project_code` digest with the one recorded before copying.
