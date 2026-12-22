# Deployment

## Development and delivery cadence

Production (`analog-canvas.tokenzhang.com`, `.github/workflows/cloudflare.yml`,
`wrangler.jsonc`) is the only hosted channel ([rationale](adr/deployment.md)).
Local commits and pushed branches publish nothing. Every merged
non-documentation change is built, deployed, verified and, if live
verification fails, rolled back. Documentation-only merges deploy nothing.

A PR may carry one target or a related batch. Review their combined risk.
Opening the PR starts its scope checks. Queue it explicitly for the required
checks on the candidate combined with current `main` (up to four at a time).
The queue squash-merges each passing candidate. Update a branch by hand only
for a real conflict.

Normal delivery:

1. Confirm scope, mainline base and release version. Start from
   `pnpm install --frozen-lockfile`; install Playwright Chromium once per
   machine/version.
2. Refresh the gate plan and preflight, run `pnpm verify:pr -- --base <base-ref>`
   and only the unfulfilled affected/build/release obligations, recording evidence
   for the candidate and environment. Build and release checks apply when
   rendering, export, Symbols or packaging can move. Full-suite triggers and
   evidence reuse follow [validation timing](testing/README.md#validation-timing).
   Fulfil the affected [Gallery regression checks](testing/README.md#gallery-census)
   and attach the aggregate results or record missing private evidence.
3. Maintainers follow up on CI and complete the [PR evidence](../.github/pull_request_template.md#evidence)
   through live acceptance. Record base and head SHAs, working-copy changes,
   platform, tools, local results, retries, reasons for skips, unavailable
   resources and unstarted checks. Document new failures and fixes, baseline
   failures reproduced at a named SHA and their disposition. For each local
   gap, link the job, candidate SHA and checks that actually ran under the
   [evidence reuse rules](testing/README.md#validation-timing). Name an owner
   and next action for each remaining gap. Include Merge Danger (reversibility
   and blast radius).
4. Push, open/update the PR and queue the exact pushed SHA:
   `gh pr merge <number> --match-head-commit <pushed-sha>`.
5. On a failed check, inspect logs, repair, revalidate and queue again.
6. Record the merge SHA, deployment outcome and observed live behavior in
   the PR, including any outstanding checks and their owners. Close accepted tasks; close a parent only after its whole scope is
   accepted. Use PR references where auto-close would precede acceptance.

Prepare any release version before merging. Keep required checks blocking.
Desktop and MCP releases have their own acceptance.

## Releasing to Production

A merged change deploys its merge commit; so does a direct push to `main`
(only under [When Production is broken](#when-production-is-broken)). To
redeploy a commit already on `main`:

```bash
git tag v<version> <sha> && git push origin v<version>
gh workflow run "Deploy Cloudflare"            # current main
gh workflow run "Deploy Cloudflare" -f ref=<ref>
```

The workflow rejects a commit not on `main` and deploys the exact bytes it
built. The `ARENA` binding needs the `analog-arena` Worker
([AnalogArena](specs/analog-arena.md#routing)) to exist first; a Canvas
rollback does not touch it.

## Deploy, verify, recover

Production records its rollback target before deploying, then verifies served
entry bytes against the candidate (as brotli to a brotli client, never brotli
to a gzip client), shell/editor/analytics, public routes, MCP manifest,
its same-origin archive and interfaces, stale-asset handling and one Agent
session create/remove. A location may serve the version before for a while, so
the entry and manifest checks repeat for up to two minutes. [MCP promotion](agent/maintenance.md#mcp-package-release)
must complete before a changed recommendation can deploy. It runs no
simulation: simulations run locally in the user's browser WebAssembly runtime.
If the deploy fails after its version goes live, or secret sync or verification
fails, it restores the recorded Worker version, verifies it and still fails the
run; without a rollback target it reports that a human must intervene.

A Worker revert does not revert Durable Objects, D1, R2, KV or data
migrations: data changes need their own backup plan, and after a rollback
measure the serving version and bindings. Update a verification assertion when
its contract changes, or it rolls back correct behavior.

### Assets across deploys

Cloudflare receives only the current build's assets. Open tabs follow the
[editor recovery contract](specs/persistence-and-recovery.md#a-page-across-deploys).

Only the deploy candidate, never `apps/editor/dist`, carries pre-compressed
brotli siblings, and only for its own build's compressible assets. A client
that accepts brotli gets a content-hashed asset from its sibling; every other
request is answered from the original as before
([worker/static-assets.ts](../worker/static-assets.ts)).

### Where the credentials live

Environment secrets are reachable only from `main` (and `v*` tags).

- `cloudflare-production`: `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`,
  `GH_OAUTH_CLIENT_ID`, `GOOGLE_CLIENT_ID`, `GALLERY_BACKUP_TOKEN`,
  `STORE_BACKUP_TOKEN`.
  Regional action routing also syncs `RESOURCE_ACTION_PEER` and
  `RESOURCE_SYNC_PEER_TOKEN` when present; they name the fixed domestic peer and
  its existing inbound publication-sync credential.
- `cloudflare-preview` (Preview retirement workflow):
  `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`.
- Worker-only runtime secrets: OAuth client secrets, `RESEND_API_KEY`,
  `AUTH_EMAIL_FROM`, `ADMIN_EMAILS`, `ADMIN_EMAILS_EXTRA`. Routine merges skip
  redundant secret sync and R2 reconciliation; manual `workflow_dispatch`
  runs, `v*` tag releases, and pushes that change `cloudflare.yml` or
  `wrangler.jsonc` since the release now serving run them, skipping names
  GitHub lacks. Change a secret by adding it to `cloudflare-production` and
  dispatching `Deploy Cloudflare`, or via `wrangler secret put <NAME>`.
- `AGENT_STATS_KEY`, the key of
  [Agent edit statistics](specs/agent-edit-statistics.md): the same value as a
  Worker secret and as the China host's `agent-stats-key` credential file. The
  China runtime embeds that file, so it exists before a release that names it.

### Point-in-time recovery

Cloudflare keeps 30 days of history for SQLite-backed Durable Objects. A
signed-in administrator can restore `gallery` (Gallery and all private Cloud
Projects), `accounts`, `analytics` or `components`:

1. `GET /api/admin/recovery?store=<store>&at=<ISO time>` returns that time's
   bookmark and the current one; it changes nothing.
2. Take a fresh [backup](gallery-backup.md): a restore discards everything
   after the bookmark.
3. `POST /api/admin/recovery` with
   `{ "store": "<store>", "bookmark": "<bookmark>", "confirm": "restore <store>" }`
   from the signed-in site's browser console (`await (await fetch(...)).json()`).
   It restarts the object and returns an `undoBookmark`; posting that bookmark
   the same way undoes the restore. `restarted: false` means armed but not
   applied until the next restart (a deploy): resend, or post the undo bookmark.

Outside regional mode, restoring `accounts` revives sessions signed out after
the bookmark and ends later ones. In regional mode, live restore of accounts,
Gallery or components returns `regional-recovery-required`. Restore isolated
state with the current authority deletion ledger intact. Call admin
`POST /api/project-sync/recover-account-deletions` with `{after: 0}` on the
isolated runtime, using the current authority as its identity endpoint.
Continue from each returned sequence until `caught-up`. Replay never allocates
a publication sequence or acknowledges a live deletion. Reconcile each
resource epoch and cursor with the live peer before serving traffic. The local runtime answers
`recovery-unavailable` for the Cloudflare bookmark API.

## Retained Preview data

Preview is retired and its domain detached, but its data (accounts, Projects,
Gallery, simulation state, R2, queues) is retained, unreachable, by the
route-free `config/wrangler.preview.jsonc` Worker that
`.github/workflows/retire-preview.yml` deploys and verifies. Never run
`wrangler delete`: it can make Durable Object data unrecoverable.
Reactivation is a deliberate migration, not ordinary delivery.

Removing repository configuration deletes no deployed Worker, secret, Durable
Object, bucket or queue. An authorized operator must still verify the
retirement of `interactive-circuit-maker-staging` and `STAGING_ACCESS_KEY`.
Never delete Production or retained Preview data while cleaning up.

## Where the simulator runs

No hosted simulator is deployed. Both the editor's Simulation workspace and
connected MCP Agents run the advertised [browser Profiles](specs/simulation-execution.md#in-browser-execution)
using the pinned ngspice WebAssembly builds and model assets served with the
editor.

Legacy hosted simulation routes (`/api/simulate`, `/api/simulation/*`, and
`POST /api/gallery/simulation-checks`) return `410 hosted-simulation-retired`.
`SimulationControlDO` remains bound as a dormant stub so Durable Object storage
and rollback paths stay intact, and the `SIMULATION_ARTIFACTS` R2 bucket stays
active for MCP `AgentSessionDO` artifact transfers.
[Simulation execution](specs/simulation-execution.md) owns the execution
contracts.

## China region

The [China runtime](../containers/canvas-cn/formal/README.md) runs
Production's release, never a separate build.

- `wrangler.jsonc` declares bindings, variables, rate limits and scheduled
  work for both regions. [`region.jsonc`](../containers/canvas-cn/formal/region.jsonc)
  lists only the region's differences, each exclusion with its reason.
  `node scripts/regional-runtime.mjs` generates `config.capnp`, the scheduled
  timer and the runtime's credential list. The merge queue checks generated
  configuration in `Core static` and selects Python tests by
  [change scope](testing/README.md#pull-request-checks). Run both locally
  with `pnpm regional:check`. A change adding Production configuration adds
  its regional mapping or exclusion in the same commit. `bundle.jsonc` carries
  `wrangler.jsonc`'s bundling `rules`; the release writes every module the
  Worker bundles (entry as `index.js`, WebAssembly, data) into `worker/` with
  `worker/modules.capnp`, which `config.capnp` loads, and the host monitor
  checks all of `worker/`.
- Every candidate carries `/regional-release/<sha>/` from
  `scripts/regional-release.mjs`. After live Production verification succeeds,
  CI writes a receipt to the private `analog-canvas-regional-releases` bucket,
  binding the commit, manifest SHA-256 and workflow run attempt. Only the
  protected CI credential writes receipts; the Worker exposes read-only
  `/api/regional-release/verification/<commit>/<sha256>/<attempt>` with no cache.
  The host reads proof from the fixed overseas origin and waits two minutes
  with the same verified candidate before `canvas-cn-release.timer` installs it: this build's
  changed files only (the previous regional release's chunks are kept for open
  tabs; downloads resume across ticks and commits), every SHA-256 and required
  credential checked, a stopped-state backup when required by the
  [regional backup policy](../containers/canvas-cn/formal/README.md#operating-rules),
  then smoke checks. Before resuming traffic, including after an interruption,
  the host checks the Worker manifest and nginx downloads against the staged
  MCP policy. A failed check switches back and alerts; that commit is
  not retried. The source and proof are rechecked before switching. Missing or
  mismatched proof leaves the current service running (`awaiting-verification`);
  network failures fail closed. A Production rollback with proof is followed
  the same way. Releases predating receipts require deliberate recovery;
  local smoke-failure rollback to the previous verified installation remains
  available. Bootstrap this gate only after its first overseas receipt exists,
  keeping the legacy updater paused during that deployment.
- Secrets and the writes switches are root-owned credential files on the
  host; every host runs identical release bytes.
- Production mails the first `ADMIN_EMAILS` address when the region has not
  pulled Projects for 10 minutes, hourly until it recovers, and daily while its
  Project journal is at least 80% full; the region's own watchers mail its sync
  and release failures.

## When Production is broken

While service is actually degraded, restoring it outranks the normal route: use
a bounded recovery action, including a direct `main` push if it shortens the
outage, and verify the Production run it starts. Afterwards record what broke,
what shipped, which checks were bypassed and the follow-up verification in the
commit or PR.
