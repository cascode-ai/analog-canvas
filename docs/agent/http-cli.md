# Shared-client command line

Use for an explicit CLI request, a start message
right after a fresh install, or a handoff that permits this verified package
before sending its Claim. See [connection rules](shared/session.md#connection).

The installed adapter runs without an MCP host: run the installer's launch
(`node <launcher>`, as a host registration does) with `--http <tool>`
(connect, connection_status, get_context, …) and the tool's JSON arguments on
standard input; the launcher passes them to the current version.
`--http batch` runs one call per JSON line (`{"tool": "...", "args": {...}}`)
on one session, answering each with one line. Send the next line only
after checking the previous result, including item refusals. After a failed
line, partial failure or pairing without a Project read, only local discovery,
`get_context` and `inspect` continue until a successful `get_context` re-arms
writes; `--http batch --continue-on-error` keeps subsequent steps enabled after
step failures for interactive drivers that inspect every reply (an unread
paired Project still needs `get_context`, and a refused pairing permits only
local discovery). Skipped calls return `BATCH_STEP_SKIPPED`.
Older versions continue after errors, so never queue dependent writes. `--http list-tools` lists
the MCP server's schemas. `--http open_canvas` opens or resumes a
[Canvas task](mcp-quickstart.md#open-a-canvas-task); pass its `taskRef` on
each later call. A task outlives its command: the next command, or the
host's MCP once it loads, takes it over without approval, so a start
message's commands keep the returned launch's default paths. `--http resource` with a URI on
stdin reads `analog-canvas://contract/tools/{name}`, the quickstart and other
references. It is the same AgentSessionClient, operation registry, validation,
error classification and download logic as MCP, with JSON content-block output
and failure exit codes. It needs the installed package and its Node version,
but no host configuration, checkout or simulator; plotting needs Python ≥3.10
and matplotlib (nothing is installed automatically).

Save edit replies privately before exit. The installed Circuit edit tools
return full receipts inline even in batch. Explicit `detail:"compact"`
includes the original lists and a `fullReceipt`. `--http circuit` retains the raw
HTTP contract. Request the full delta to keep cleared findings.

Each invocation is a new process: connector credentials persist, process-local
context does not: name `documentId`, or each command works in the Cell then
open in the editor. Set `ANALOG_CANVAS_API_URL` to the exact server. The
connector file is per origin; `ANALOG_CANVAS_MCP_CONNECTOR` overrides its path
(never a token). Legacy commands can share the default file without taking a lease. For a
Claim handoff, always set this override to a fresh private absolute file and
`ANALOG_CANVAS_TASK_DIR` to a separate private absolute directory per origin
and task. Never borrow another connector.

A `project_cells` `bind-workspace` target persists only when
`ANALOG_CANVAS_TASK_DIR` names an absolute task directory (one per task, apart
from credentials); otherwise CLI binding is rejected. Tab switches do not
retarget it; a closed or replaced copy fails closed (`bind-workspace` with
`workspaceId:null`, then choose another); a new Claim clears it. Result bases
follow the MCP rules, never the working directory.

For caller-managed exact retries, `--http circuit` takes the published Circuit
request unchanged, including requestId and transactionId: keep it before
sending. After an uncertain exit, [reconcile](shared/session.md#after-dispatch)
first. A supported retry requires that unchanged envelope on the original
target. A higher-level call allocates new IDs. It is not a simulation retry
command: an uncertain non-Circuit write needs reconciliation first. The client
owns bearer refresh, credential storage, bounded retries and verified
downloads; do not rebuild them. Circuit rules: [native authoring](shared/authoring.md).
For raw HTTP, use the exact origin's `/api/agent/kit`.
