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

Each code belongs to one category, which MCP errors name in `category`. Act on
the category unless the code is listed after the table.

| Category                   | Codes                                                                                                                                                                                                                                                             | Action                                                                                                          |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `retryable`                | `RATE_LIMITED`, `REQUEST_TIMEOUT`                                                                                                                                                                                                                                 | Back off, then retry the same request ID and payload                                                            |
| `network`                  | `NETWORK_FAILURE` (MCP only)                                                                                                                                                                                                                                      | The adapter could not reach the site: once it answers, read the current state before repeating a write          |
| `editor-offline`           | `EDITOR_OFFLINE`, `EDITOR_DISCONNECTED`                                                                                                                                                                                                                           | Keep the editor open and retry once it reconnects; an MCP task calls `open_canvas` with its `taskRef`           |
| `unrecoverable-credential` | `TOKEN_EXPIRED`, `TOKEN_INVALID`, `CONNECTOR_EXPIRED`, `CONNECTOR_INVALID`, `CLAIM_INVALID`, `CLAIM_EXPIRED`, `CLAIM_ALREADY_USED`, `CLAIM_ALREADY_REDEEMED`, `SESSION_EXPIRED`, `SESSION_NOT_FOUND`, `SESSION_REVOKED`, `SESSION_TAKEN_OVER`, `PROJECT_REPLACED` | The connection is over: an MCP task calls `open_canvas` with its `taskRef`; a Claim pairing needs a fresh Claim |
| `request-rejected`         | the rest                                                                                                                                                                                                                                                          | Act on the message; the same request gets the same answer                                                       |

These act otherwise than their category:

- `SESSION_REVOKED`: the user ended the session. Ask before reconnecting; an
  MCP task then starts a new one, as the MCP quickstart's Recover a Canvas task
  says, and a Claim pairing needs a fresh Claim.
- `SESSION_PAUSED`: the user paused the Agent in Canvas; retry once they resume
  it. `REQUEST_IN_PROGRESS`: that request ID is still running; retry it later
  with the same payload.
- `REQUEST_RESULT_UNAVAILABLE`: the request ran but its answer is gone; read
  the current state instead of repeating it. `REQUEST_ID_REUSED`: a changed
  payload needs a new request ID.
- `PROJECT_CONTEXT_STALE`, `NO_ACTIVE_PROJECT`: read the current context and
  re-plan, without reconnecting.
- `SESSION_TAKEN_OVER`, `CLAIM_ALREADY_REDEEMED`: another adapter drives the
  tab; `connect` without a Claim takes it back, or use another tab and its own
  Claim. `CLAIM_WRONG_SITE`: use the server registered for the address in the
  copied connection message.
- `ADAPTER_UPDATE_REQUIRED`: follow its `nextAction`: update from this site's
  MCP manifest, then connect from a new conversation; the Claim or connector
  stays valid.
- `AGENT_SESSION_LIMIT`: open the task again once a slot is free as its
  message says.
- MCP Canvas task codes (`CANVAS_APPROVAL_PENDING`, `CANVAS_TASK_HELD`,
  `CANVAS_TASK_NOT_FOUND`) are in the MCP quickstart's Canvas task sections.

File and Simulation resources return their own domain errors; recoverable
input/execution failures do not revoke the session. Use
[diagnostic policy](shared/diagnostics.md) for findings and the
[task workflow](workflow.md) for completion scope.
