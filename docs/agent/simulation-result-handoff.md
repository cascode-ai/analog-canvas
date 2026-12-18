# Agent simulation result handoff

## Read a Run

Send one `simulation_results` request for a terminal Run.

```json
{ "request": { "operation": "record", "runId": "<runId>" } }
```

Over HTTP send the inner request with the Simulation envelope. To discover
support, include `"includeRunRecord":true` in Circuit `capabilities`. For a pending
Run use `simulation_run` / `read` to wait. A rejected Prepare has no Run ID.

- `record.input` identifies the saved request, bindings, sweep index and point,
  preparation digest and input hashes. Check `digestCoverage` before relying on
  a netlist or Testbench digest. The record version is independent of
  `input.experiment.version`.
- `resolved` describes preparation. Follow the cited statements, drawn fixture
  cards and model sections. Parasitics are declarations. The observed runtime
  model tree has its own digest in `execution.environment.models.contentSha256`.
  An output interval cannot establish internal steps.
- Read `execution.status`, `execution.collection`, `diagnostics.problem` and
  `evidence.publication` independently. Use each measurement's ID, occurrence,
  unit, source, judgment and reason. `null` means unknown or unavailable.
  An empty list means no entries were recorded.
- `current` is separate. A live `reassessment` cites the revised limits. If
  `reassessmentOmitted` is true, use the live Run read. History has no live
  match proof. Add `"format":"run.json"` inside the request to save the reply's
  `text` as `run.json`. It contains only `record`, is read-only and cannot run.
- Check `omitted` and `evidence.issues`. A file reference identifies captured
  bytes. Availability is checked when read. Use `simulation_data` with the
  returned IDs for `specs.json`, `experiment-resolution.json`, `result.json`,
  `outputs.json`, raw files or logs. If the directory is omitted, send
  `evidence.continuation` to `simulation_results`, then page with `nextOffset`.
  A missing file never starts a simulation.

Response excerpts for a completed AC Run, an execution failure and a
historical Run with incomplete evidence follow. IDs and unrelated fields are
omitted.

```json
{
  "record": {
    "schemaVersion": 1,
    "execution": { "status": "completed", "collection": "complete" },
    "measurements": [
      {
        "id": "run.cir:3:1",
        "name": "measure_ac_gain_1k",
        "value": 41.5925,
        "unit": "dB",
        "judgment": "failed",
        "source": {
          "path": "run.cir",
          "line": 3,
          "text": "* @spec measure_ac_gain_1k > 80 unit=dB"
        }
      }
    ]
  },
  "current": {
    "inputStatus": "changed",
    "reassessment": {
      "results": [
        {
          "value": 41.5925,
          "expected": { "operator": ">", "value": 40 },
          "judgment": "pass"
        }
      ]
    }
  }
}
```

```json
{
  "record": {
    "execution": { "status": "failed", "collection": "complete" },
    "diagnostics": {
      "execution": [
        {
          "severity": "error",
          "text": "Warning: singular matrix:  check node vdd#branch"
        }
      ]
    },
    "measurements": [
      { "value": null, "judgment": "not-evaluated", "reason": "run-incomplete" }
    ]
  }
}
```

```json
{
  "record": {
    "input": { "experiment": null, "bindings": null },
    "measurements": null,
    "evidence": {
      "issues": [{ "name": "specs.json", "code": "ARTIFACT_UNAVAILABLE" }]
    }
  },
  "current": null
}
```

## Lifetime

A prepared input has a short start-validity window (not a retention deadline
or lease); queued inputs of a started batch stay valid. Completed runs and
batches (`expiresAt: null`) stay readable for the host's lifetime, and
repeating the original start request ID returns the same run. Session-workspace
drafts (`expiresAt: null`) last until discard or host teardown.

Artifact bodies are Project-scoped browser (IndexedDB) evidence. Disconnect
clears authorization and memory handles, not bodies: a new authorized host for
the same Project can read a known artifact ID; another Project cannot. Local
Agent downloads are independent of the browser.

After reconnecting, `history` (MCP `simulation_results`) lists retained terminal runs newest
first (`limit` default 10, max 100; pass `nextCursor` as `cursor`), without
bodies. `storage: persistent` is in browser storage (origin-local, not Cloud
Save); `memory` only in the current host. Use `record` with the retained `runId` and
download selected files as needed. A historical `read` is a shortened receipt with saved
status and any retained error; it cannot tell whether current inputs match and
grants no execution or cancellation authority. Large finished receipts omit
arrays only after publication (`resultPreview`); download complete files.

Over HTTP, File `simulation-input` `action:"downloads"` with 1–32
`artifactIds` returns `downloads` in order, each ready, pending or failed
independently. Download ready ones; retry pending ones with fresh request IDs,
never a new simulation. MCP `simulation_data` `sync` does this itself.

## GUI handoff

Project-folder runs share a read-only history with the GUI without opening the
panel, changing its folder or replacing a human run. **Project runs** shows
owner and state; **Open result** restores a completed result without
rerunning. The originating session owns execution and cancellation; a project
observer stores completed artifacts as Project evidence even if the Agent never
reads. Revocation cannot erase a completed handoff or cancel a human run;
revocation before handoff is reported unavailable. Session-workspace runs stay
private.

Archives stay in the browser and describe the captured input. See the
[archive rules](https://github.com/cascode-ai/analog-canvas/blob/main/docs/specs/simulation-evidence-storage.md#browser-admission)
for capacity and retention, or [evidence storage](simulation-evidence-storage.md)
for usage and recovery.

`.icproj.json` exports are source-only. A restored run with a captured Project
offers **Download project + results…**, a ZIP evidence bundle of the
prepare-time `project.icproj.json` (omitted when too large or changed during
preparation) plus `results/`.
