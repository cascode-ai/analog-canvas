# Circuit responses and recovery

Read structured fields, diagnostic paths and object IDs before messages. A
successful transaction confirms edit validation, not visual quality or
electrical performance.

## Receipts

`revision` is current; a dry run (`applied: false`) leaves it unchanged, may
return `proposedRevision`, and is not a committed change.
`diff.changedObjectIds` names touched objects; `resolvedRoutes` gives their
normalized polylines (check them after moving instances or editing paths). MCP
receipts count the Cell's `errors` and `warnings` and name stages such as
compile and commit; `unwiredPins` counts the errors that are pins not wired yet
(`MISSING_PIN_NET`), as most are mid-drawing; errors beyond it need attention.
A structure-only change (`create-cell`) leaves the open Cell unchanged with no
findings; `changedObjectIds` names the new Cell. `STATE_CHANGED` means
re-inspect and reconsider, not retry.

## Recovery by cause

| Cause                                                         | Action                                                                                                         |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| INVALID_REQUEST / MCP EDIT_SCHEMA_INVALID                     | Fix the reported fields from the current schema; changed input needs a new identity                            |
| ACTION_COMPILE_FAILED                                         | Fix every action in `issues` and resend the whole list; one with `dependsOn` is fixed by fixing that placement |
| STALE_REVISION / STALE_STRUCTURE_REVISION / MCP STATE_CHANGED | Refresh affected facts and reconsider the operation                                                            |
| EDIT_PRECONDITION                                             | Inspect path/objectIds for locks, pin maps or state; never reorder edits to bypass validation                  |
| PERMISSION_DENIED                                             | Narrow the operation or obtain authorization; no alternate mutation path                                       |
| SNAPSHOT_TOO_LARGE                                            | Select an existing child Document or report the limit                                                          |
| RENDER_TOO_LARGE                                              | Request bounded render regions                                                                                 |

## Session and transport codes

The adapter reports `category`. HTTP callers can look it up here.

| Category                   | Codes                                                                                               |
| -------------------------- | --------------------------------------------------------------------------------------------------- |
| `retryable`                | `RATE_LIMITED`, `REQUEST_TIMEOUT`                                                                   |
| `network`                  | `NETWORK_FAILURE` (adapter only)                                                                    |
| `editor-offline`           | `EDITOR_OFFLINE`, `EDITOR_DISCONNECTED`                                                             |
| `unrecoverable-credential` | `TOKEN_EXPIRED`, `TOKEN_INVALID`, `CONNECTOR_EXPIRED`, `CONNECTOR_INVALID`                          |
| `unrecoverable-credential` | `CLAIM_INVALID`, `CLAIM_EXPIRED`, `CLAIM_ALREADY_USED`, `CLAIM_ALREADY_REDEEMED`                    |
| `unrecoverable-credential` | `SESSION_EXPIRED`, `SESSION_NOT_FOUND`, `SESSION_REVOKED`, `SESSION_TAKEN_OVER`, `PROJECT_REPLACED` |
| `request-rejected`         | the rest                                                                                            |

Decide whether a write ran from the code and `error.dispatch.state`
when present. A category alone cannot authorize a retry.

| Code                                                                            | What is known                            | Next step                                                                                                                                  |
| ------------------------------------------------------------------------------- | ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `EDITOR_OFFLINE`                                                                | This attempt was refused before dispatch | Wait for the same editor. The client retries at 500, 1000 and 2000 ms under the same ID. An earlier lost reply still needs reconciliation. |
| `EDITOR_DISCONNECTED`, `REQUEST_TIMEOUT`, `NETWORK_FAILURE`, `INVALID_RESPONSE` | Outcome unknown                          | Reconcile the original operation. Never repeat the high-level tool.                                                                        |
| `REQUEST_IN_PROGRESS`                                                           | The original request is pending          | Wait and check its activity or run.                                                                                                        |
| `REQUEST_RESULT_UNAVAILABLE`                                                    | Completion recorded, result unavailable  | Verify effects. Completion alone proves neither application nor success. Do not replay.                                                    |
| `REQUEST_ID_REUSED`                                                             | Different payload or target              | Find the original request. Never change its identity to bypass the refusal.                                                                |
| `RATE_LIMITED`                                                                  | Refused                                  | Respect Retry-After with bounded backoff.                                                                                                  |
| `PROJECT_CONTEXT_STALE`, `NO_ACTIVE_PROJECT`                                    | Target changed or missing                | Recheck the original working copy and revisions before replanning.                                                                         |

1. Keep the original client, origin, taskRef or session, working copy,
   Cell, revision and request ID. Read `inspect({"target":{"kind":"activity"}})`
   or authenticated GET `/api/agent/sessions/{sessionId}/activity`. Match
   request ID, resource and operation. Missing history proves nothing.
2. Check the same target with a fresh read. Compare the revision and
   intended effects, including human changes. For File imports inspect the
   destination Cell. For Project actions check the workspace or saved version.
   For Simulation read the same run or batch and check history. Ending a wait
   does not cancel execution. Report partial or unresolved effects explicitly.
3. Only a supported exact retry can use the original payload, IDs and
   target headers. Circuit retries keep transactionId and expected revisions.
   A new MCP edit generates new IDs. Never resubmit to obtain evidence,
   switch clients or transfer a pending write to another copy.

For approval, held tasks, revocation and lost credentials see
[connection recovery](shared/session.md#connection). On
`ADAPTER_UPDATE_REQUIRED` follow the site's update instructions. On
`AGENT_SESSION_LIMIT` wait for a slot.

File and Simulation resources return their own domain errors; recoverable
input/execution failures do not revoke the session. Use
[diagnostic policy](shared/diagnostics.md) for findings and the
[task workflow](workflow.md) for completion scope.
