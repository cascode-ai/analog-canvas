# Analog Canvas MCP quickstart

## Open a Canvas task

`open_canvas({})` opens a Canvas tab for this task at the configured origin,
or reuses the open one: this process's task (`task: "reused"`), else the
latest task an ended conversation or process left with its tab online
(`task: "resumed"`, no approval). A successful reply includes the `taskRef`,
`sessionId` and live Project and Cell context, revision included. A resumed
task may hold that conversation's work: `resumedFrom` names the host that
left it and when, so confirm the Project and Cell in `context` before editing.
Wait for `projectRead: "ready"` before importing or editing. Pass the returned
`taskRef` on every tool call for the task, a subagent's included. Switch
Projects in that tab with the Project tools; call
`open_canvas({newTask:true})` only for work that needs a tab of its own.

If approval is pending, have the user approve in the browser, then retry
`open_canvas({taskRef})`: it waits for the same page while that page is open.
A signed-in user can choose **Allow and remember this device**, so later
tasks for this site, installation and account open without a click
(`trusted: true`) and act as that account. For a closed, revoked or held
task, see [Recover a Canvas task](#recover-a-canvas-task).

## Recover a Canvas task

- Retry `open_canvas({taskRef})` to check or reopen the task. A tab that only
  lost its connection keeps the task (`EDITOR_OFFLINE` until it reconnects); a
  new tab opens only once the page reported closing or its approval lapsed.
  Wait for `projectRead: "ready"`. If
  recovery is `"previous-project-unconfirmed"`, verify the Project and
  revision before continuing earlier work. Each task has its own working copy
  and credentials.
- `CANVAS_TASK_HELD` means another running MCP process holds the task. Wait for
  its holder if continuing that work. Use `open_canvas({})` for independent work.
  `CANVAS_TASK_NOT_FOUND` means the `taskRef` names no task of this site:
  call `open_canvas({})`.
- `SESSION_REVOKED` means the user ended the task in Canvas, or the account
  trusting this device signed out or switched. Ask before reconnecting:
  `open_canvas({})` may reuse or resume another task still online, and
  `open_canvas({newTask:true})` starts a new one, which the user approves
  unless they trust this device. **Stop trusting this device** in the Agent
  panel or **Account → Settings → Agent access** ends the device's
  trust and its trusted tasks.
- `REVIEW_TARGET_CHANGED` on image export means the receipt is stale. Read the
  current revision and explain the change before exporting it. A restored copy
  has a new `workspaceGeneration`. Report the recovery and confirm the live
  copy before presenting an image as current.

## Connect

For a dedicated task, see [Open a Canvas task](#open-a-canvas-task). For a
user-provided Claim, use the manual connection below.

Use the manual connection for a page the user paired using a Claim. Run it
in a separate MCP process from dedicated Canvas tasks.

`connection_status({"refresh":false})` reports the loaded version and bound
API origin (`runtime.apiOrigin`) locally. When the origin matches, `connect`
with the Claim once (omit it to resume the saved connector); the exchange
checks compatibility and its `site` names the bound origin. Read
[installation](mcp-install.md) only for a missing, wrong-origin or incompatible
adapter. The reply is authoritative context (identity, counts, revisions;
`access` with the granted `scopes` and every tool this server offers, by
group; `capabilities`, the Circuit resource's operations and edits, where a
resume counts edit kinds as `editKindCount` and `connect({"detail":"full"})`
lists them), so reuse it. If `context` is null,
check `contextUnavailable` and read `get_context({"refresh":true})`
through this pairing before reporting readiness. Confirm the Project,
`workspaceId`, Cell and revision. See [connection recovery](shared/session.md#after-dispatch). MCP manages credentials, request IDs
and expected revisions.

`access.tools` lists routes for this mode. Grants and the target determine
whether each operation can run. A host that defers MCP tools loads
one (e.g. by tool search) before concluding it is missing.

Later processes resume the saved revocable connector without a claim; keep it
private. `ANALOG_CANVAS_MCP_CONNECTOR` overrides its file path, never a token.
The default file (one per origin) belongs to one running MCP process at a
time. `connect` without a claim takes it over, even from another running
process (an abandoned chat's adapter never blocks a new one); that process
then gets `SESSION_TAKEN_OVER` naming the taker's pid. The new holder
sees `previousHolderPid` on takeover. A process connected
with a claim while another holds the file keeps its connector in memory. Give
each parallel worker its own connector file, or share one file to share a page
on purpose. A Claim connects one adapter: parallel chats each open their own
editor tab and connect with its Claim. A reused Claim is
`CLAIM_ALREADY_REDEEMED`; an adapter replaced by a later redemption or a
takeover gets `SESSION_TAKEN_OVER` and needs its own tab and Claim (or
`connect` without one to take the connection back). Disconnect or expiry
revokes the session; Project switches do not.

Automation that opens the editor itself (a headless browser driving batch
workers) opens `/editor?agent=pair`: the page connects on load as **Connect
Agent** does, without the panel, and `await window.analogCanvasAgent.claimCode()`
returns its claim. It rejects when the page is already paired, connecting
failed or the claim expired; a page that resumed its pairing keeps it. Never
put the claim in a URL, storage or log.

`compatibility.status: "outdated"` (and `runtime.status` of
`connection_status`) means this adapter is older than the origin's manifest
release `latestVersion`. Its `upgrade.update` step is
`connection_status({update:true})`; when `runtime.update.auto` is `"off"`, ask
the user first. For pending or failed launches use [updates and recovery](mcp-install.md#updates-and-recovery).
`UPDATED` stages the release for the next launch.
`LAUNCHER_ABSENT` means install with `upgrade.hosts`. An unreadable manifest
omits `latestVersion` and never fails `connect`.
`compatibility.unsupportedEditKinds` lists edits this adapter lacks: upgrade
from the exact origin's manifest before using one. `UNKNOWN_EDIT_CONTRACT`
means upgrade the adapter, not a new Claim or Project Code replacement. A
running adapter never changes version mid-conversation: an update takes effect
in the next conversation, and the host is never restarted automatically.

## Read only what the task needs

- New instance endpoints:
  `inspect({"target":{"kind":"pins","instanceIds":["<stable-id>"]}})` (≤64).
- Known objects' geometry:
  `inspect({"target":{"kind":"geometry","objectIds":["<stable-id>"]}})`.
- Other inspections reuse the clean full Snapshot; `refresh:true` rereads
  after a known human change.

Plan with the current revision; accepted receipts need no reread. Replan after
a stale revision and keep `verify` for milestones. Simulation `prepare`
freezes its input, so start/read/download need no circuit reread.

## Task guidance

- Local circuit delivery: `import_file` with `action:"open-local"`. See
  [file delivery and its receipt](analog-canvas://reference/mcp-tools?section=Import%20a%20local%20source) for the source root and
  version fields.
- Netlist to review: [start a review](analog-canvas://reference/mcp-tools?section=Start%20a%20review).
  Reuse a usable drawing and keep one live Canvas revision across images and Web.
- Circuit editing: [authoring](shared/authoring.md), then the built-in catalog
  for unfamiliar symbols (`analog-canvas://catalog/builtins?symbols=nmos,pmos,port`
  selects IDs); [tool details](mcp/tools.md) for less common calls.
- Simulation: [simulation calls](mcp/simulation.md); any authored or imported
  circuit is a valid input.
- Failures: [error codes](response-semantics.md). Keep uncertain write/start
  identities and reconcile before repeating; never restart a run to fetch
  results.
- Gallery reuse: `gallery_circuits` `action:"insert"` (entry ID,
  `targetDocumentId`, `position`; one undo, no tab), with the Editor's login.

Use displayed parameters directly; `describe_tool` (`tool`, `operations`,
`field`, e.g. `{"tool":"simulation_plot","field":"/request/formats"}`) is for
unfamiliar fields and the ones a listing names without fields
([contracts](mcp/tools.md#contracts-and-input-errors)).

Sessions renew on Agent operations and manual edits with a 30-minute idle
deadline; a person present in the open editor extends it up to 8 hours after
the last operation or edit. Keep the editor open; closing connection details
does not disconnect ([session rules](shared/session.md)). Bootstrap fallback
follows the [connection rules](shared/session.md#connection); an established
session stays on its chosen transport.
