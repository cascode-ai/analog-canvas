# China regional runtime

## Memory and availability

The pinned standalone runtime enables `--expose-gc`. Regional Canvas, egress
and artifact receivers collect unreachable request wrappers every 128 entries,
or on the next entry after 30 seconds. Live streams, transactions and durable
state remain reachable; collection never restarts a process or deletes data.
This policy belongs only to the standalone runtime, not hosted Cloudflare.
Qualify its memory plateau and artifact/session survival with the actual pinned
binary and candidate bundles before deployment; raising a limit alone is not
a memory-growth fix. The service's soft/hard budgets are 6/8 GiB on the 16 GiB host.

The entrance admits at most 512 in-flight requests, reserving 32 slots for Auth
and Project writes. Four additional slots in both the runtime and the queue
protect reads of the homepage, Editor and private health route from ordinary
traffic. The public probe gets the same live response as a browser, including
failures and handover waits. Gallery lists and aggregates, individual entries
and SVG previews admit 2, 4 and 4 simultaneous reads respectively, each with
up to 96 waiting. If one of those reads or a protected page waits 250 ms
for headers, each Gallery limit drops to one until ten seconds after the
stall clears.
No per-user download quota applies. Requests wait outside the runtime for up
to 5 seconds in a queue of 512 with 32 places reserved for critical operations.
Available slots serve up to three critical requests before one eligible
ordinary request; a
maintenance backlog reopens in bounded batches. Exhausted capacity or waiting
time returns 503 with Retry-After before forwarding. Abandoned queued requests
and active reads release their slots. Accepted writes remain tracked until
their outcome is known and are never replayed.
The private loopback `GET /__regional/health` verifies the collector and Auth
store response; browser/peer access is refused. Host monitoring probes this
entrance independently of traffic and checks the service's cgroup pressure and
headroom. Sustained failures notify through the existing incident deduplication.

The China region runs Production's release on one host under the pinned
workerd ([standalone runtime](../README.md)), implementing the
[Project contract](../../../docs/specs/regional-projects.md),
[publication replicas](../../../docs/specs/regional-resources.md) and
[regional sessions](../../../docs/specs/regional-login.md). Delivery rules are
in [China region](../../../docs/deployment.md#china-region); this file owns the
host.

## Files

- `config.capnp`, `canvas-cn-scheduled.timer` and the credential block of
  `canvas-cn-formal.service` are generated from `region.jsonc`; never edit
  them by hand.
- `canvas-cn-release.py` installs releases; `maintenance.py` captures the
  stopped-state backup; `formal-backup.sh` invokes its daily handover;
  `scheduled-tick.py` runs Production's
  scheduled work; `sync-tick.py`, `resource-sync-tick.py` and `sync-alert.py`
  drive and watch replication. Each has a Python test beside it.
- Namespace keys in `region.jsonc` and state paths are persistent identities.
  One process owns a state directory; never start two writers on it.

## One-time host setup

1. User `canvas-formal`; the pinned workerd at
   `/opt/analog-canvas/runtime/workerd-2026-09-11` (hash in the standalone
   README); nginx including `nginx.conf` as
   `/etc/nginx/conf.d/analog-canvas-formal.conf`.
2. Root-owned credential files in `/etc/analog-canvas-formal`, one per name in
   the service's generated `LoadCredential` block, written without a trailing
   newline. `project-writes-enabled` and `resource-writes-enabled` contain
   exactly `true` or `false`. Inbound,
   outbound and admin synchronization tokens are separate; the opposite region
   uses the inbound token for its delivery. `regional-client.json` follows the
   Auth contract and its secret equals `identity-token`.
   `project-region-users.json` lists the confirmed cohort, the same list as
   the source's `PROJECT_REGION_USERS`. Provision `project-sync-expansion`
   with `off` before the first release that embeds it. Start `project-compress-journal` at
   `false`. Enable it only under the [Project journal contract](../../../docs/specs/regional-projects.md#rules).
   `sync-alert.json` holds `apiKey`,
   `from` and the authorized recipient `to`.
3. Install `canvas-cn-release.py` with sibling `maintenance.py` and
   `observations.py`, plus `canvas-cn-release.service` and its timer, from a
   release once and enable the timer. From then on releases install
   themselves; their first install also enables the scheduled, release
   alert and formal backup timers. When upgrading from a runner that predates
   the formal backup timer, enable it once after its first install.
   Replication timers are enabled by an operator.

The browser entrance is `127.0.0.1:8082` (an SSH forward during the trial).
Public and trial nginx listeners forward business requests through the
independently installed `canvas-cn-ingress.service` on loopback port 8794.
Its root-accessible Unix control socket is never proxied publicly. Install
its pinned Node 24.22.1 Linux x64 runtime (archive SHA-256
`6c172a9ab6718f7b801fb5a7bd486af2ee5e32758086a04b84fcce2aa77095e6`)
and `ingress.mjs` at `/opt/analog-canvas/ingress/ingress.mjs` before enabling
this release runner. Business deployments do not restart the entrance.
After an entrance change, compare its installed digest with the verified
release. Upgrade it separately in a maintenance window after checking the
control socket for holds, uncertainty and active work. Preserve receipts and
the previous executable. Expect stream reconnections. Verify the digest,
live homepage and private readiness after restarting the entrance.
Bootstrap with the legacy release timer paused: start and verify the entrance,
reload nginx, and wait for all old nginx workers and their direct backend
connections to end before the first handover. Do not force a worker shutdown
deadline or assume reload moved an existing WebSocket to the new entrance.
Restore the release timer after the verified runner is installed.
Only successful content-hashed public build files bypass the Worker; retired
names return an uncached 404. No API or account response is cached there.

During handover the entrance holds at most 512 new requests for at most 60
seconds, never replays a sent request, and cancels handover if accepted ordinary
requests have not drained within 3 seconds. It then ends event streams and
WebSockets so their clients can reconnect to the same domestic entrance.
Before holding the entrance, allow running background ticks up to 90 seconds
to finish while the website keeps serving; otherwise defer the handover.
Release queued requests only after runtime readiness and Project status reports
`fenced: false`. Release, backup, rollback and recovery run the normal Project
sync coordinator to reconcile a restart fence before reopening; they never
clear a fence locally or require unrelated historical backlog to drain. Genuine
failures remain failures. Record additional request waiting on the host as an observation,
not a 5-second release gate or an inference from a successful version update.
The Agent recovery target remains 10 seconds. Keep the bounded entrance hold and
readiness checks; do not repeat live restarts solely to meet a timing target.
An abandoned browser write still drains its accepted upstream operation. A
complete Circuit v3 envelope with a discovery operation and its required IDs
is a read for maintenance, including when its reply is lost. The owning relay
validates the original body. Inspection is bounded. Incomplete or unclassified
writes can fence maintenance when acceptance remains uncertain.

`/var/lib/canvas-cn-ingress/uncertain-write` preserves unresolved writes across
entrance restarts. The owning relay proves successful Circuit writes from its
durable ledger after authorization. A proof on the original reply settles the
write even if the reply body is lost. An exact authenticated retry resolves
only the matching request fingerprint, including after a Project context or
Cell roster change, or a request result eviction. The entrance never initiates
a retry.

For a keyed `POST /api/projects`, the entrance registers a one-use ticket on
loopback and persists it before forwarding the authenticated creation. The
domestic Project store claims that ticket before reserving a quota slot. The
store commits the creation and its receipt in the same transaction. A lost
reply triggers a local receipt lookup. A committed creation or an atomically
cancelled, unclaimed ticket releases only that attempt. A capable local
store can also return a version 2 handoff after privately storing the full
creation intent and revoking the old executor. The entrance validates the
ticket, operation version and operation binding before removing the marker.
The store then owns recovery across restarts. Other Projects can proceed
without consuming an entrance journal slot for the waiting creation.
A live writer, an unproven claim or an older unknown marker still fences
maintenance. The marker records
an opaque ticket and may include the interruption phase and socket error code.
Keep it private. A lookup never submits a Project or advances a sync cursor.
The store may prune unclaimed tickets after ten minutes and finished claims
after 30 days; it retains unresolved claims. A pruned ticket supplies no
evidence for clearing a marker. Registration checks the existing API limit
for the browser's address before allocating a receipt.

When upgrading this pinned entrance, deploy the compatible domestic Worker
first. From the host, send a fresh ticket (12 hexadecimal Unix-millisecond
digits and 52 random hexadecimal digits) to `POST /__regional/project-create-receipt`
on `127.0.0.1:8792`, using a JSON object with `ticket` and `action`.
Verify `register` returns version 1, the same ticket and state `registered`;
then `settle` that ticket and verify state `denied`. This creates no Project.
Install the new entrance only after this check and the existing clean
handover checks pass. If an older workerd serves its usual missing-route
response at registration, the new entrance forwards the create once under the
legacy write fence. A rollback after registration cannot trigger a second
dispatch; an unrecognized response on the private route returns 503.

Install the operation-aware entrance and maintenance tools before enabling a
new operation writer. The package hashes the Worker's
`project-create-operation-format.json` into `release.json`. Deploy a reader
with `{"read":1,"write":0}` first. Enable writes in a later release when its
rollback target already reads version 1. Both the release and daily backup
stop dispatch, drain existing writers and check the loopback store's pending
versions and counts. Unknown markers still block both. An incompatible
rollback or unreadable inventory cannot start a handover. The protected
control socket remembers the required reader and a digest of the counts by
version and blocking state across an entrance restart. Before resuming
traffic or sync, the runtime must return the same inventory. This also
applies after a failed release rolls back and after the daily backup.

The daily backup keeps its three-second drain. If only in-flight HTTP
reads remain when that drain expires, the entrance returns `busy-drain`
and resumes dispatch. The same daily service releases the normal release
and backup locks, resumes replication and waits 60 seconds before its next
attempt, then 180 seconds before a final attempt. Each attempt checks the
current release again. The journal for `canvas-cn-formal-backup.service`
records the deferral or final failure. Outstanding writes, a hold already
in effect, storage errors and unrecognized refusals end the run immediately.
The unit permits 96 minutes overall. After the first hour the scheduler
declines a new attempt, leaving the original 30-minute backup budget intact.

Use the existing host tools to distinguish waiting from a maintenance block.
From the domestic host, POST `{"action":"capabilities"}` as JSON to
`http://127.0.0.1:8792/__regional/project-create-receipt`. Each
`pending` row gives the number of recoverable operations and its
`blocked` subset. Ordinary waits resume on the Project sync timer. For
operations needing attention, POST `{"action":"diagnostics"}` to the same
private endpoint. It lists up to 20 opaque operation references, the reason,
the first observed time and the scheduled retry time. Timestamps are Unix
milliseconds. A separate global write fence appears as `uncertain: true` in
`curl --unix-socket /run/canvas-cn-ingress/control.sock http://localhost/status`.
Inspect only the time and category of the private entrance records, leaving
the record and the original ticket intact until acceptance is proven.

The stopped-state backup includes the complete store, its operation inputs
and receipts, its hashed format declaration, and the pending inventory.
Before restoring to an isolated copy, run
`python3 maintenance.py --verify-restore ARCHIVE_DIRECTORY --reader RELEASE_DIRECTORY`.
After starting the isolated reader, repeat with
`--isolated-url http://127.0.0.1:PORT` before allowing its recovery timer
to run. The second check compares the reopened store's inventory against the
archive. Only verified releases should be used as readers.

An incomplete marker update or an unclean entrance stop leaves maintenance
fenced, including when the latest marker could not be written. Keep one
entrance per state directory. Resolve legacy and unclassified records before
deliberately clearing the marker and any `.next` or `.running` guard with the
entrance stopped.

Release and backup refuse an unresolved write before staging or stopping the
runtime. The host monitor checks the verified Production target and the
installed release independently of the updater and carries the lag clock across
target changes and missed observations. A fresh mismatch can alert and a fresh
match resolves version lag. Recovery confirmation requires a fresh match.
An unfinished archive stays in failure until the recorded capture is published
or its existing checksum verified. A later complete install can close a legacy
failure with no capture ID. Other same-version recovery requires live backend
readiness in addition to the matching commit.
The host monitor belongs to `adm` so nginx's daily `0640 www-data:adm` log
rotation does not revoke its read access; the service retains its empty
capability bounding set.
Publication reports record `lastObservedAt` when the completed observation is
written. Freshness uses that time, falling back to `lastAttemptAt` for older
reporters; the start time of a slow but progressing tick must not masquerade as
a stopped reporter. Replication lag, progress and caught-up checkpoints keep
their existing meanings.
A snapshot always completes a full checksum pass while the writer is stopped;
live file timestamps cannot prove that memory-mapped writes have been copied.
The entrance waits up to 60 seconds. Regional commands, writer lookup and command
capabilities allow 120 seconds; nginx allows 150 seconds. Longer maintenance
still refuses queued requests without replaying accepted writes.
Paused background timers are recorded before stopping in
`/var/lib/canvas-cn-maintenance/paused.json`; recovery restores that exact set
after real runtime readiness, including an interrupted daily backup.

Keep `analog-canvas-origin.tokenzhang.com` on the overseas Worker. Pin the
Project and publication peers, `identity-url` and `transportOrigin` to that
host before splitting browser DNS. The release runner uses it by default.
Only the Auth contract's browser routes are proxied there in shared-domain mode.

The release owns the public nginx template. Use its release runner with
`--public-mode stage` to serve the canonical TLS certificate on loopback
port 8443 against the private runtime. At cutover set the shared-domain
origins and restart `canvas-cn-formal.service` to load them, then use
`--public-mode open --filing-number '京ICP备…号-1'`
with the issued number. Public HTTPS listens on IPv4 and IPv6 port 443.
The browser home page links that number to the MIIT site. `--public-mode off`
removes the public listener. Run these commands under the formal release lock
and keep public settings on the host. A release from before the public
template serves only the private listener.

The installer stages smaller gzip copies of verified, content-hashed JavaScript
and CSS before switching the release. Nginx serves a gzip copy when the client
accepts it, with the original available for byte ranges and clients without
gzip support. If backup admission needs the space used by these copies, discard
them and check backup admission again before switching.

Hangzhou negotiates gzip for published Gallery previews and bulk downloads,
ordinary and pinned Gallery lists, tag counts and the Analytics summary. Each
route applies its access rules before encoding eligible bodies up to 512 KiB.
Cache policies apply to both encodings.

When upgrading an already open IPv4-only host, reapply `--public-mode open`
with the current release runner and the existing filing number before adding
Hangzhou to mainland AAAA answers. Before removing the IPv6 listener, restore
the previous AAAA route and allow cached answers to expire.

## Host observations

`host_monitor.py` and `observations.py` ship in the verified regional release.
The existing `canvas-ops-monitor.timer` uses its existing state and mail
credential; releases update its unit without enabling another schedule. Its
service pins the verified source copy in sibling `monitor-releases/<commit>`,
outside the website release cleanup, so old installers cannot delete it on
rollback. New monitor installs retain two source versions. Failed installation restores the prior unit.
On the first upgrade from an installer without this unit support, install the
verified release's monitor sources and units under the release lock, using
its installer's `install_units` routine, then reload systemd. Keep the existing
schedule, credentials and notification history.

Observations include non-loopback TCP listeners and changes to the release's
runtime config, Worker bundle and sync service units (including overrides).
Only SSH and dual-stack HTTPS are expected on non-loopback addresses. These
checks report sustained drift after two minutes and never alter services,
ports or credentials. Listener checks do not prove firewall reachability;
public HTTPS must also be checked from outside the host. Only changed file
names and port numbers enter the monitor state, never configuration bodies.

## Operating rules

- The release monitor is `/var/lib/canvas-cn-release/monitor.json`. To retry
  a refused commit after fixing its cause (usually a missing credential),
  delete that state file.
- Rate limits use nginx's client address; behind the SSH trial entrance every
  browser shares one address and therefore one allowance.
- Project and Publication workers sample private entrance readiness on loopback
  without credentials. A failed probe or at least 50 ms of pressure keeps
  Publication transfers and card lookups serial at the start of a pass.
  Project sync always runs one ordered exchange. After a successful delivery
  with no fence or pressure it can start up to three more within three seconds.
  A repeated cursor or unsuccessful delivery stops the burst. The last
  exchange keeps its full timeout. Only confirmed catch-up resets the lag clock.
- Project sync fails a tick on `retry`, `blocked`, `disabled`, a remaining write
  fence or 120 seconds without catch-up. The monitor records both cursors,
  failed delivery stage and available journal samples. Capacity alone never
  fails a tick. See the [regional Project contract](../../../docs/specs/regional-projects.md)
  for capacity alerts and recovery. The region pulls and pushes without an
  inbound domestic URL. The sync service never starts a stopped runtime.
- Project and Publication failure mail requires two minutes of unhealthy
  observations after the monitor detects an anomaly. A monitor report of
  blocked or disabled sync alerts at the next check,
  including escalation from an open incident with a less urgent report.
  Failure mail includes the direction, durable cursor and observed cause when
  available. An escalation waits in the delivery state during an unresolved send.
  Publication observations expire after 120 seconds. When only observation
  freshness is missing, record it silently until five continuous minutes,
  then send one warning. A preceding retry does not start this clock.
  A confirmed stall can escalate the warning. A blocked direction still
  alerts immediately. Once a slow single transfer succeeds, its store can
  use the remaining pass without overlapping another write to that store.
  Publication backlog stays recorded without mail while every unfinished
  direction advances within five minutes, for at most thirty minutes without
  catch-up. Old or invalid reports cannot prove progress. Progress never clears
  a health failure, skips a record, or confirms recovery.
- Release mail reports a new failure at the next check, including the stage
  and safe error class when known. A previous failure retained while another
  candidate settles or awaits verification neither opens nor resolves an
  incident. Retry must persist for two minutes before mail. An uncertain
  write escalates an open release incident.
  Thirty minutes of verified version lag escalates an open host incident.
  The host retains a critical escalation while an earlier email is unresolved.
- Host Agent errors, CPU/memory/throughput warnings,
  slow API warnings and thirty-day certificate warnings are record-only.
  Core service/HTTP failures, critical capacity, backup and security conditions
  remain email-eligible; fourteen-day certificate expiry remains actionable.
- The release runner measures staging and compression space every 15 minutes.
  Only required bytes and measurement time reach the host sampler. It marks
  estimates over 20 minutes old as stale and retains the larger known budget.
  Capture always checks actual capacity again before proceeding.
- A five-minute HTTP error window (at least 20 requests, five 5xx and
  10% errors) needs fresh failures at each sample for two minutes. At
  least 20 errors affecting half or more requests in a single clock
  second trigger the same condition immediately. Agent errors stay private.
- In the private host report, `actions` counts explicit regional outcomes
  over five minutes, bounded to 4,096 events. Check availability and
  truncation before interpreting counts. Keep refused, unconfirmed,
  superseded, mixed, syncing and visible outcomes separate. HTTP status
  alone cannot establish whether a write committed. Compare the Publication
  delivery observation with the stream positions. Expired observations
  cannot prove progress. An unsupported resource version requires a compatible
  reader before retry.
- Related symptoms of a service outage share an incident. Independent
  backup, disk, release and certificate conditions can recover separately.
  An incident sends once and can escalate once on becoming critical. All scopes require ten minutes of healthy observations before
  one recovery email, only after an accepted warning or failure email. Uncertain sends reuse their idempotency
  key for up to 23 hours. Production separately alerts when the region stops
  pulling. Confirm test delivery before opening writes.
- Hosted simulation is retired (simulations run in the user's browser WASM), so
  no regional simulator tunnel or operator proxy is started.
- The formal backup timer and release runner serialize snapshots with release
  installation. Take a pre-release snapshot when the verified manifest changes
  the [state version](state-version.json), Project file format or stored Project
  operation format. Increment the state version for incompatible or irreversible
  store migrations, bulk data rewrites and storage moves, including changes that
  leave the SQL schema intact. Code rollback uses the live store. When the
  previous release cannot read that store after a migration, plan an independent
  recovery and acceptance check. Keep that checkpoint until acceptance, including
  for irreversible maintenance outside a release.
  Legacy manifests use the earlier non-asset change check. Transitioning
  between legacy and versioned manifests requires a snapshot. Every install
  drains, checks reader compatibility and smoke-tests the selected release.
  Seed a private incomplete copy while serving.
  Pause scheduled and synchronization timers, wait for their active ticks, and
  hold the entrance before stopping the sole writer. Reconcile the copy with
  checksums and deletions while stopped, then start the selected release and
  verify it before resuming requests. There is one stop/start per handover.
  Daily backups use the release readiness budget. Restore paused timers as
  soon as requests resume, so restart reconciliation is not held behind
  compression. Cleanup failure must not skip timer restoration.
  Compress and publish the captured copy atomically after service resumes.
  Code rollback retains the live store. An archive failure leaves the capture
  in place and the healthy release serving. The release runner retries the
  recorded capture every 15 minutes after a failure. Release and daily jobs
  reclaim marked, unsealed seeds past the 2-hour job window. The daily task can
  resume one sealed capture. A legacy capture with a release record requires
  explicit recovery.
  Once two marked daily archives exist on distinct Beijing dates, keep the
  latest daily on each of the two newest dates and at most the newest release
  snapshot captured since the latest daily. Use capture time for coverage, so a
  delayed archive cannot retire a newer checkpoint. In this rotation, check the
  retained recovery points' archive digests before deleting covered snapshots.
  Keep explicitly protected and newly published snapshots until their archive
  operation completes. Preserve legacy points without a kind when a newer daily
  does not yet cover them.
  Until the first marked daily, use the legacy publish-time policy and defer
  the new rotation until the second daily date is available.
  Keep the current and preceding verified code packages within the three
  retained release directories by default. Archive longer daily backup history
  and independently retained migration checkpoints off-host.
  Capture checks free space before seeding. The budget includes the live data
  size, the largest of the last three compressed archives plus 25%, and 1 GiB
  of operating space. With no archive history, use the live size to estimate
  the compressed size. Budget growth since the last measured seed at full
  size before applying the margin. The monitor checks the release runner's
  estimate, reports stale values and the last rotation outcome, and measures daily
  age from the latest digest-verified daily capture. A release snapshot budgets an additional compressed
  archive for the next daily capture, using the same size estimate. Installs
  without a capture preserve the 1 GiB operating reserve.
  When space is unavailable, the timer retries the verified release once
  capacity returns. Compression preserves the stopped-state copy if it reaches
  the operating reserve. If a larger archive exceeds the estimate, reclaim an
  older checkpoint's disk space after verifying its independent copy.
  Low space for the next capture alerts after five minutes outside capture.
  Less than 1 GiB free alerts after two minutes at any time.
  Follow [daily journal maintenance](recovery/README.md) for local archive
  verification and paired retirement after the cloud backup. Keep production
  data off operator computers. For an optional disaster rehearsal, proceed as follows.
  Schedule the host's off-host file backup after the formal timer. Restore a
  completed archive from that independent copy, verify `state.sha256`, and
  check its database and artifacts in isolation. Record the drill in the
  private backup root `/var/backups/analog-canvas-formal/offsite-restore.json`
  as `{"verified":true,"archive":"<directory name>","sha256":"<archive digest>"}`.
  Restore into a separate directory and port, clear restored sessions
  and pending handoffs before connecting it to the authority. Follow
  [regional recovery](../../../docs/deployment.md#point-in-time-recovery)
  before exposing the restored instance. A release rollback must understand
  erased Project receipts once deletion is active.
- Keep maintenance output private. Run the checkout's
  `project-checkpoint.py inventory DATA BACKUPS CODE [OTHER_ROOT ...]` with
  the formal data, backup and release roots plus the parents of incident,
  reconciliation, preview and isolated restore workspaces. Allocated bytes
  count hard links once. Supply the release runner's private monitor file
  with `--release-state FILE` to preview rotation eligibility with pending
  captures protected. The inventory grants no retirement authority. Review
  historical copies separately with their owner, current use, independent
  recovery evidence and retention obligations.
- `project-checkpoint.py status PEERS` reads journal capacity and pending
  age on both peers without requiring a recovery point. For a paired dry run, use
  `project-checkpoint.py assess INDEPENDENT_ARCHIVE RECEIPT READER ROLLBACK PEERS`.
  Use a verified off-host copy and the private restore receipt above. For
  journal maintenance include `captureSha256` in that receipt, the SHA-256
  of the independently verified `capture.json` binding kind, time and release.
  Provide two verified regional release directories and a mode 0600 JSON file keyed
  by `cn` and `overseas`, each with its trusted `url` origin, `status` token and
  `admin` token. Use HTTPS outside loopback. Reserve a private temporary
  filesystem large enough for the isolated restore. Supply the last report
  with `--previous FILE` for growth over up to 48 hours in the same epoch.
  Missing proof or a refused preview means eligibility is unknown.
- For the manual off-host command, `--apply` takes the regional release lock,
  restores again, checks both peers and applies at most one batch per peer.
  Repeat from the same independent copy until both report zero. Stop on any
  refusal or lost response. Reassess both peers before resuming. Retain that
  independent recovery point and compatible rollback code until a verified
  replacement covers both floors. Never move a restored cursor manually.

## Publication replicas

Publication replication is opt-in on each side. On the source set
`RESOURCE_REGION=overseas`, the separate peer and admin tokens and
`RESOURCE_WRITES_ENABLED=true`; a code push enables none of them.

- Seed Community, Components, every configured Dataset source and each
  store's interaction stream through the admin-authenticated HTTP entrance
  until each answers `more=false`. Seeding
  adds change metadata only. A later snapshot-schema expansion backfills
  already tracked resources explicitly; never clear metadata or cursors.
- The private `resource-sync.json` names `localOrigin`, `peerOrigin`,
  `localTokenFile` and `peerTokenFile` (owned `root:canvas-formal`, mode
  `0640`). Only loopback may use HTTP; the runner refuses redirects and checks
  region, stream, cursor and payload hash.
- Enable the publication timer after both peers are configured, reach
  caught-up and compare IDs, owners, status and content before opening
  domestic publication writes. A failed stream is never skipped by advancing
  its cursor.

The [Project contract](../../../docs/specs/regional-projects.md) owns
journal retention, abandoned quota reservations and regional recovery.

## Visitor statistics

Country lookup is opt-in. Install the nginx GeoIP2 module and use a host
[MaxMind GeoIP Update schedule](https://dev.maxmind.com/geoip/updating-databases/) for
`GeoLite2-Country` in `/var/lib/GeoIP`. Keep the download credential on the
host and the database readable by nginx workers. Once the database is present,
take the formal release lock. Install root-owned copies of
`nginx-analytics-country.conf` and `nginx-analytics-country.map` from
`/opt/analog-canvas/current-formal/` into
`/etc/analog-canvas-formal/nginx-analytics-country/`, run `nginx -t` and reload.
Refresh the host copies under the same lock when changing the integration.
To disable lookup, remove both copies, test the configuration and reload.

Analytics replication is opt-in. Use the existing peer token to prepare the
source at `POST /api/analytics-sync/prepare`, then read its authenticated
`GET /api/analytics-sync/summary`. After verified backups, pass that summary
as `{summary}` to the region's admin-authenticated
`POST /api/analytics-sync/activate`. Activation freezes the local baseline and
starts durable collection; save `GET /api/analytics-sync/baseline` privately
before the first admin-authenticated `POST /api/analytics-sync/tick`.

After that tick succeeds and the existing statistics APIs agree, enable
`canvas-cn-analytics-sync.timer` and `canvas-cn-analytics-alert.timer`.
The monitor at `/var/lib/canvas-cn-analytics-sync/monitor.json` contains only
counters. Failed delivery keeps the immutable batch; do not advance its
acknowledgement or delete its queue. Alerting uses the existing mail service.
If the importer refuses historical data, preserve it and reconcile before
opening traffic; never discard the baseline to bypass the refusal.

The [analytics contract](../../../docs/specs/regional-analytics.md) owns
retention and recovery. After activation, rollback targets must understand
analytics collection and receipts. Never restore an old snapshot over live
counters or re-import it under a new stream identity.
