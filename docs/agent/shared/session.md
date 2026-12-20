# Session contract quick reference

## Connection

Follow the user's actual handoff. MCP-only rules out CLI and raw HTTP.
A legacy HTTP fallback grants no CLI permission. Keep existing installation,
system Node and host processes intact. Report the client, exact origin and
last verified step. Keep secrets private.

| Before sending a Claim                                                   | Next step                                                                                                                                                                                                                                  |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| New Web task                                                             | MCP `open_canvas`, or the CLI's `--http open_canvas` while a fresh install waits for the host to load it. Keep `taskRef`, including during approval or resume. A held task belongs to its holder. Never move pending work to another task. |
| Callable MCP                                                             | Check `connection_status({"refresh":false})` and match `runtime.apiOrigin` exactly. Send Claim JSON to `connect` once. Omitting the Claim resumes the saved connector and can take it from a live process.                                 |
| Missing tools in a known stdio host                                      | Check its Node against the origin's manifest. Install once, preserving settings. Check download, verification, startup, registration and host loading separately. A local probe only proves startup.                                       |
| No callable tools, verified runnable package and explicit CLI permission | For a Claim, use its `--http batch` with fresh private connector and task paths for this origin and task. Check each result before sending dependent work.                                                                                 |
| No usable package or runtime and HTTP authorized                         | Use the origin's Kit README. Without secure execution and private credential handling report the blocker.                                                                                                                                  |
| Wrong origin, identity, digest or applicable signature                   | Stop at that step. No fallback.                                                                                                                                                                                                            |

Report readiness only from a live Project read. Reuse returned `context`
with the grants. If absent, read `get_context({"refresh":true})` on the
same pairing. Check Project, working copy, Cell and revision before writing.
An older page may omit `workspaceId`. Use a permitted workspace list to
confirm the active copy or report the gap. Never assume identical Project
IDs imply identical copies.

## After dispatch

Keep the original client, origin, session and task. A Claim lasts 30 minutes.
After a lost reply, resume **only** its matching saved connector, or retry
in the original process within two minutes with the same private
`x-agent-redemption` key. This rotates both credentials. Legacy unkeyed
redemption accepts an unkeyed retry but cannot distinguish callers. Never
drop or replace a key. If identity is lost, the window elapsed or another
caller redeemed it, stop and ask the user to check the original tab.

A connector resume rotates the in-memory bearer. Ask the relay even past
the saved deadline because activity can extend it. Pause waits for the user.
Respect scope refusals. Revocation, expiry or an invalid connector require
new authorization. A version refusal before redemption preserves the unused
Claim or connector. For uncertain writes see [recovery](../response-semantics.md#session-and-transport-codes).

## Operations

Circuit operations are exactly `capabilities`, `snapshot`, `transact` and
`render`. A transact carries exactly one of edits, structureEdits, wireIntent,
semanticIntent, a browser-planned command, or high-level actions; commands and
actions reuse the GUI planners and Edit Engine. Simulation and File are
sibling resources. The static authoring catalog is not Project state.

Reuse a request ID only for an exact-payload retry. The current OpenAPI and
`capabilities` define this session's scopes, edit kinds and limits.

Dry-run is optional. Actions are planned on the current Document and
committed in one browser step; raw transactions and undo/redo keep their
revision guards, and not every concurrent human edit produces STATE_CHANGED.
Prefer receipts and targeted reads; refresh on stale revisions or uncertain
outcomes.
