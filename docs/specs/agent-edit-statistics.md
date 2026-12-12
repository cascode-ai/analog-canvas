# Agent edit statistics

Status: `proposed`

Primary owner: first-party analytics (`apps/editor/analytics`) and the Agent
relay (`worker/agent-session-do.ts`). #2749.

What the site counts of Agent work, for Analytics and the Gallery. Sessions
follow [Web Agent Session](web-agent-session.md); collection and replication
follow [regional visitor statistics](regional-analytics.md).

## Rules

- An edit is one Agent request after which the editor reports a changed
  Project: an object or Cell added, removed or modified. Reads, dry runs,
  refusals, failures and requests that change nothing are not edits.
- The editor reports an edit only to the relay, naming the Project it
  changed, and keeps that report for a same-ID retry. The relay counts each
  request ID at most once and never returns the report to the Agent. An edit
  whose reply is lost and never retried is not counted.
- Creating a session, or approving its launch, binds it: this fixes whether
  it is counted, its cohort and its owner. Every session counts, automated or
  without a browser, unless that request asks not to be counted (Do Not
  Track, Global Privacy Control or the site's own opt-out); a changed choice
  applies from the next binding. A session bound while its account region
  could not be reached counts as not signed in.
- Cohort `team` is an account with a site role (Owner, administrator,
  moderator, AI seat); every other session is `external`. Only the cohort is
  kept, never the account.
- A project is one owner's copy: the Project id with its owner, who is the
  signed-in account, else the visitor cookie, else the session. Copies of one
  Gallery entry made by different people are different projects.
- Session and project hashes are HMACs under one key both regions share,
  because account and Gallery Project ids are public. A region without the key
  counts nothing. Rotating the key starts a new 30-day window.
- Every request a counted session's bearer authenticates is an Agent API
  request, retries and refusals included. Each is counted per UTC day with the
  bytes of its body and of the relay's answer (an event stream's answer counts
  0). A request still being answered as its session ends, or the one that ends
  it, is not counted. These totals keep no project; `all` is the sum of both
  cohorts.
- A session sends absolute per-day tallies and totals; stores merge them by
  maximum, field by field, so retries, reordering and replays never add.
- Hashes stay 37 UTC days (the 30-day window plus the 7-day regional
  allowance); afterwards only per-day counts per cohort remain. They leave the
  analytics store only through its private backup and peer stream.
- Edits and traffic add up over every UTC day since the first day a counted
  session sent an edit or traffic, and are listed per day for the last 98
  days, clamped to that day.
- Projects and sessions are counted once each over the window, the 30 UTC
  days ending today, and per listed day; a day whose hashes are gone counts
  them per cohort. Analytics does not show them.
- Analytics and the Gallery show only `all` figures; the Gallery cites them
  once 30 days are collected.
- Analytics opens with Agents, above the visitors. The tool-text tokens since
  `since` lead, with tokens, API requests, edits, tool calls and traffic
  since `since` beside them; until a tool call is counted, edits lead with
  requests and traffic beside them, and no figure is drawn.
- The figure draws the days since `since` as 7 nodes of 1, 2, 7 or 14 UTC
  days, the fewest that hold them; past 98 days the oldest fortnight leaves.
  A node or line pointed at or tapped reads its days in the figure and in the
  figures beside the lead, which keeps the total.
- Agents connected only to a local folder never reach the site and are not
  counted. The model's own token usage is not counted; tool text is counted in
  tokens by the MCP adapter with one tokenizer, which Analytics names.
- A new envelope field, regional event kind or payload field is readable in
  both regions before anything sends it.

## Contract

- Editor-to-relay envelopes may carry `edit: {projectId}` beside `timing`.
- Both regions hold the shared key as `AGENT_STATS_KEY`
  ([where the credentials live](../deployment.md#where-the-credentials-live)).
- `GET /api/analytics` adds `agent` once collection has started:
  `{since, from, to, all, external, days}`: the first day collected, the
  first day listed and today. `all` and `external` are
  `{projects, edits, sessions}`, edits since `since`, projects and sessions
  over the window, `all` deduplicated across both cohorts; `days` lists each
  day from `from` to `to`: its `date`, its edits per cohort as `all` and
  `external`, and both cohorts' `projects` and `sessions`. Readers ignore the
  field when absent.
- `agent` adds `traffic: {all, external}` once traffic has been collected,
  each the nine `agent-traffic` totals since `since`, and each `days` entry
  adds `traffic`, both cohorts' totals that day. Readers ignore them when
  absent.
- Regional event kind `agent`: `{day, session, project, cohort, edits}`.
- Regional event kind `agent-traffic`: `{day, session, cohort}` and nine
  whole-number totals: `requests` (at least 1), `requestBytes`,
  `responseBytes`, `toolCalls`, `toolCallRequests`, `toolTextInputTokens`,
  `toolTextOutputTokens`, `mcpRequests` and `legacyMcpRequests`. The middle
  four are the MCP adapter's tool calls that reached the site, the requests
  that named one, and its token estimates of their arguments and text
  results. The last two are the requests of a session whose claim or resume
  named an adapter release (`x-agent-adapter-version`), and of those the ones
  whose release is older than 0.17.138, the first that names its tool calls;
  any other request is a direct HTTP request. A relay older than them leaves
  both out, and stores read them as 0.
- `x-agent-tool-call` (MCP adapter): one id per tool call, sent on each of its
  HTTP requests; the relay counts a tool call on the day it first sees its
  id.
- `x-agent-tool-text: <adapter>,<input>,<output>` (MCP adapter): one adapter
  client's running `o200k_base` token totals of tool arguments and text
  results over completed tool calls with a request that arrived in the
  session, under that client's random id; the relay records each id's growth
  per day, so a restarted adapter counts from 0. A failed call counts its
  arguments only. Images are not estimated, and the last call of a session
  that sends no further request is not counted.

## Acceptance criteria

Editor tests through `liveAgentEditor` show which operations report an edit
and which Project they name, including a retry after a lost reply. A Worker
test with the real relay and analytics objects runs the six samples of #2749
and reads `/api/analytics`. The analytics collector and authority tests carry
a China tally into the global result, count a copy seen in both regions once
and ignore replays. The Analytics page tests open with the band from a summary
with `agent`, read a node's and a line's days, lead with edits before any tool
call and omit the band without `agent`.

Pinned so far: edit counting, in
[`agent-edit-report-live.test.ts`](../../apps/editor/src/agent/agent-edit-report-live.test.ts),
[`workspace-agent.test.tsx`](../../apps/editor/src/agent/workspace-agent.test.tsx)
(reports beside replies, retries, background tabs and copies between them),
[`agent-session.test.ts`](../../worker/agent-session.test.ts) ("Agent edit
statistics", the six samples, Agent traffic and MCP tool calls),
[`tool-call-statistics.test.ts`](../../apps/mcp-server/src/tool-call-statistics.test.ts)
(the adapter's tool headers) and
[`privacy-page.test.tsx`](../../apps/editor/src/components/privacy-page.test.tsx);
the readers, in
[`worker.test.ts`](../../apps/editor/analytics/worker.test.ts) ("Agent edits",
"Agent traffic")
and [`editor-shell.spec.ts`](../../apps/editor/e2e/editor-shell.spec.ts);
the figure's nodes and lines, in
[`agent-ribbon-geometry.test.ts`](../../apps/editor/analytics/agent-ribbon-geometry.test.ts),
and its circuit, Canvas's own export of a built-in example, in
[`agent-circuit-ink.test.ts`](../../apps/editor/analytics/agent-circuit-ink.test.ts).
