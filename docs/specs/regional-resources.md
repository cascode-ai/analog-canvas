# Regional publications

Status: `proposed`

Primary owner: Gallery, Component Library and regional runtime.

Gallery, User Components and Dataset publications use origin-owned replicas;
their likes and reviews use writer-owned replicas.
[Private Projects](regional-projects.md) retain their separate two-writer protocol.
The [regional action contract](regional-actions.md) requires the same authorized
operations through either entrance and lists the delivered command coverage.

## Rules

- The publishing region alone commits edits, moderation, withdrawal, restoration
  and deletion. The other region serves a local replica and routes an authorized
  user's command to that writer. The storage guard is internal, not a restriction
  on which entrance an owner or moderator may use. Existing IDs, owners, retained
  versions and publication status survive copying.
- Dataset comparison figures/netlists, community reference images and fix
  history follow the same publication origin. Keep comparisons imported before a
  drawing and audit records retained after its deletion; seeding covers these
  identities too.
- Either region likes or reviews any entry it serves. Each like
  (`entryId:userId`) and review (its ID) belongs to the region that last wrote
  it and travels in the store's `-interactions` stream; that writer commits an
  unlike or review resolution requested through either entrance. A withdrawn like is re-claimed by whichever region
  writes it next; each claim raises the identity's generation, and a higher
  generation wins. Equal generations were written concurrently: both regions
  keep the overseas record. Blind-review visibility is unchanged.
- An interaction a region no longer owns keeps its place in that region's
  sequence as a no-op, so the receiver's cursor reaches the source tail.
- Likes and reviews that exist when interaction replication first starts are
  indexed in the same transaction; no seeding step is required for them.
- Each Gallery/Dataset store's `-opens` stream carries daily per-entry counts,
  never visitor identities. Each region owns its monotonically increasing
  component; the displayed total is their sum. An identical retry changes no
  count. A lower component, changed epoch or out-of-order page is refused.
  Counts accepted before activation initialize that region's component exactly
  once, without replacing the other region's records. Opens accepted during
  catch-up or a code rollback continue to advance the local component.
  Pages carry at most 500 current components and 512 KiB, with independent
  ordered cursors and receipts. Open-count envelopes are version 1; publication
  snapshot versions are unchanged. Keep components, aggregate, epochs and receipts
  together in a native Durable Object recovery or full stopped-state ECS backup.
- Deleting an entry or account removes only locally written likes and locally
  owned publications; the other region removes its own, and its likes stay
  hidden with their missing entry until then.
- Profile renames commit a coalesced, ordered byline effect with the authority's
  profile update. The domestic account-maintenance tick pulls at most 50 effects
  through the authenticated authority transport; a domestic rename applies its
  effect before answering success. Activation seeds existing human names once.
  A storage trigger retains later profile changes even when an older runtime runs.
  The authority retries its own Gallery effects in that same maintenance cycle.
  `POST /api/resource-sync/bylines/run`, authenticated with the resource-sync
  admin token, advances only that region's byline cursor by at most 50 effects.
  It reports `head`, durable `cursor`, processed `sent` count and `caughtUp`;
  replay resumes the cursor without running account deletion or simulation checks.
  An accepted regional profile change whose byline is not yet materialized returns
  `503 byline-propagation-pending`; its committed intent remains retryable. A later
  profile revision supersedes an earlier in-flight response rather than reverting it.
  Each writer updates only its own publications and retained versions; those
  updates reach copies through publication synchronization. Monotonic per-account
  revisions reject older effects, including late replies, and the writer's latest
  name overrides an older session's publication byline. Retired names are redacted
  and deletion clears the local name cache. Preserve authority clock/effects,
  consumer cursor and name revisions in native recovery, without resetting cursors.
  A consumer cursor ahead of the restored authority head fails closed and requires
  explicit recovery reconciliation; it must not silently discard the cursor.
- Aggregate maintenance, retention and automatic simulation checks operate only
  on locally published resources; foreign copies must not make a profile rename fail.
- Both regions can publish new resources. An incoming publication ID already
  belonging to local data is a collision, including unseeded historical data;
  refuse it without overwriting. Imported snapshots do not produce outbound changes.
- Source transactions atomically advance a durable change index. The index
  coalesces intermediate changes into the current resource snapshot and retains
  deletion markers. This is state replication, not a replayable business-event log.
- Each Community, Component and Dataset store has separate publication and
  interaction epochs and cursors. A receiver accepts only the next response
  requested from its durable cursor. Repeated identical receipts are harmless;
  changed receipts, wrong streams, changed epochs, invalid hashes and
  out-of-order deliveries are refused. A successful reply binds the submitted
  origin, stream, epoch, sequence and digest in its receipt. The top-level
  sequence acknowledges that event, while `appliedThrough` reports durable
  progress separately. For a legacy duplicate reporting a later sequence, the
  runner checks the receiver's durable position in the same epoch.
- Peers advertising `X-Canvas-Resource-Batch: 2` exchange batch requests on
  the authenticated `changes` route with the same header. The response echoes
  the version when it understands batch delivery. Pages carry at most eight
  current snapshots and four MiB of JSON. Read each page from the target's
  durable cursor. Its entries chain through `after` even when coalescing skips
  sequence numbers. A record too large for a page uses the single-snapshot
  transport. The receiver verifies and commits snapshots in order, returning
  exact receipts for the accepted prefix and the first refusal if there is one.
  After an interrupted response the runner rereads the durable cursor. Batch
  support is optional during rollout and rollback. Publication and interaction
  pages require the receiver advertisement and the source echo. Opens and
  activity retain their existing transports. The runner may transfer up
  to three independent stores concurrently. Delivery stays ordered in each
  store. The monitor shows source backlog and the wall time spent reading
  pages and receiving them.
- Scheduled Gallery netlist and component marks, testbench moves and Gallery
  Sim publication share one regional budget. Count current change-index rows
  beyond the durable cursor in the same epoch. Use at most 64 slots, starting
  with 16 plus the last five minutes of new receipts, less pending snapshots.
  A nonempty queue without recent drain, inconsistent positions or missing
  or stale receiver evidence defers publication. Work in pages of up to eight.
  Persist rule versions even when the computed answer is unchanged.
- At 50 ms of foreground wait, quarter intake before subtracting pending work.
  At 250 ms, defer optional updates, except one row per pass when no change is
  pending, so a host that stays busy still finishes them. The one-time removal
  of deleted circuits' pictures does not wait. Keep normal authorizations and
  reserved capacity. Resume from stored versions when pressure clears. The
  authenticated status reports observation time in Unix milliseconds, recent
  confirmations and cumulative scheduled mark and migration sequence increments.
  These increments measure origin, not queue depth.
- Snapshots are version 2; a receiver refuses any other version with 409
  `resource-version-unsupported`. Version 1 was never received in Production,
  so the two never mix.
- Resource snapshots contain only their allowlisted resource tables. Private
  Cloud Projects, sessions, credentials and live jobs are excluded.
  Analytics uses its own [collection protocol](regional-analytics.md), never
  publication snapshots.
  `gallery_entries.submitter_email` and `submitter_provider` never leave their
  region; a snapshot naming them is invalid and copies keep the column default.
  Owner IDs and private testbenches replicate; existing resource permissions
  still govern access to them and to hidden publications.
- Schemas match by table names and keys, independent of physical column order.
  A receiver accepts a snapshot whose columns are a subset of its own; absent
  columns take the local default, and absent trailing tables (such as an older
  sender's `component_versions`) hold no rows. A column or table the receiver
  lacks blocks the stream with 409 `resource-schema-newer` without advancing
  its cursor. Deploy compatible readers overseas then in China before enabling
  writes requiring a new field. On rollback keep the compatible reader, stop
  incompatible writes and replay from the durable cursor after upgrade.
  Empty tables send only keys. Omit a registered legacy default only when
  every row has that value and the earlier reader has equivalent semantics.
  Edited Review history, inactive records and nonzero pass rounds require
  capable readers. Review reply snapshots carry the extra table. A reply snapshot from a rolled-back
  writer waits for the new schema. Restoring the reply triggers requeues the
  writer's reply snapshots.
- A column migration recreates the replica guard and change triggers, so new
  columns are change-detected and read-only on copies. The previous release's
  replica statements keep working against this state, so a rollback can start;
  rolling forward again restores this release's triggers.
- Before import, each account ID in a snapshot's owner, component author, like
  and review columns is looked up at the identity authority
  ([Project identity checks](regional-projects.md#rules)) after the receipt is
  known to be new. An account the authority reports missing (since deleted) is
  imported and counted in stream status as `missingAccounts`; copied rows grant
  no authorization. An unavailable authority answers 503 and is retried; an
  answer naming another account blocks with 409 `unknown-owner`.
- A resource snapshot is limited to 24 MiB and 10,000 child rows per table.
  Oversized resources block their stream with an error; they are never truncated.
  Peer bodies may be gzip-encoded; limits apply to the inflated bytes.
- Dataset records retain their source namespace and the
  [Gallery's mutation permissions](community-gallery.md). Imports and drawing
  fixes commit at the publishing region through the same command boundary;
  direct writes to copied records remain refused.
- Publication daily admission remains enforced by each region's existing API;
  it is not a globally reserved quota. Imported rows count in local admission
  after catch-up. Private Project quota coordination is unchanged.
- An authority retirement removes the account's owned publications, components,
  likes and reviews in both stores. A stale snapshot for the retired owner
  advances the original receipt without restoring the resource. The publishing
  region marks a retired publication's tombstone so either receiver can clear
  its likes even when that stream reaches it first. Preserve independent audit
  records. The cleanup receipt covers the retired account's live rows. Other
  accounts' likes on a foreign publication clear with its origin's tombstone.
  Unknown legacy bylines retain their existing import rules.
- No remote request is required for ordinary reads or local publication. Sync
  retries in the background; one blocked stream never stops the others and
  stays visible in monitoring.
- Source restore runs with all publication writes closed. Reconcile peer cursors
  and current data before enabling writes; a lower source sequence or a different
  epoch is not repaired by resetting a receiver. Retain replication metadata and
  deletion markers with backups.
- Opt-in configuration leaves existing deployments unchanged. Snapshot seeding
  adds replication metadata; it does not rewrite resource content or owner IDs.
  Actual source activation and public DNS opening are separate delivery steps.

## Contract

[The shared inventory](../../config/gallery-sources.json) expands each Dataset
into publication, interaction, open and activity streams. Each family declares
its writer, field policy, bootstrap, deletion, reader and writer versions.
Both peers serve status and ordered changes, and the runner observes both
directions. Authenticated status and change responses advertise `X-Canvas-Resource-Version`.
An explicit mismatch blocks that direction. An absent header keeps legacy negotiation.
Reject ambiguous names and incomplete or incompatible coverage before polling.
Register each snapshot column once in [field policy](../../worker/resource-fields.ts)
as local, replicated or authority-checked. An unclassified column prevents
replica initialization. A field uses its existing stream. Open counts and
private activity keep their dedicated codecs. Identity, private Projects
and Analytics retain their independent authorization and recovery contracts.

The HTTP entrance is `/api/resource-sync/{stream}/{status|changes|seed}`.
Streams are `gallery`, `components`, the configured Dataset source keys, and
`gallery-interactions` plus `{source}-interactions`, and `gallery-opens` plus
`{source}-opens`. Open-count streams initialize automatically and have no seed
operation. Peer and seeding
credentials are separate. The replication entrance accepts those credentials.
The [regional action contract](regional-actions.md#command-delivery) owns the
public card-summary exchange. Authenticated China Gallery streams offer bounded
card jobs through `GET status?card-jobs=1` and accept checked selections through
`POST changes?card-jobs=1`. The publication cursor advances through snapshot
delivery. Receiving requires
`PROJECT_IDENTITY_URL` and `PROJECT_IDENTITY_TOKEN`.
Authenticated `GET /api/resource-sync/gallery/status?card-coverage=1` reports
public Community card counts for evaluated, queued, retrying, eligible unqueued
and skipped evidence on either region.
Authenticated `GET status?id=<entryId>` on a Community or Dataset
publication stream returns that entry's latest change sequence in the
stream's epoch. For an untracked entry, it returns the stream head.

The China runner records each direction's `{status, reason, cursor, observedAt}`
and resumes the rotation at an unvisited direction after a partial tick.
Start with independent stores, including their related streams under the
same store limit. A lone backlog can use one extra lane every other group.
Under foreground pressure use one lane. A transport timeout yields that
store for the tick. Every delivery reads the durable receiver cursor. Monitor
state only schedules work and reports observations.

Unvisited observations keep their timestamps and refusals. A budget ending
preserves the last observation; it does not establish success or failure.
Observing a valid new event marks that direction pending before delivery.
`caught-up` requires every direction's observation to be caught up and within
the existing 120 s health window. The whole-set catch-up timestamp is the oldest
required observation. Stale evidence remains pending; blocked streams keep
health `error`. Report unknown, stale and blocked counts separately from
measured backlog and local and peer request time. Attempt times never renew
an observation. Limit turns to 30 s and the remaining tick. One single
transfer that exhausted its turn can retry with the full following tick
on a dedicated lane while two other stores progress.
Status requests allow 15 s, uploads add 1 s per
256 KiB and downloads can use the remaining turn.

## Acceptance criteria

- Publish in either region, copy, restart, browse and reuse the same resource.
- Like and review an entry in either region; both regions show the same records.
- Origin updates and deletions reach the copy; duplicate/stale deliveries cannot
  overwrite a local resource or resurrect an old copy.
- Dataset stores remain separate, and replication does not publish private
  Projects, submitter contact details or login credentials.
- Offline catch-up, invalid delivery and metadata-preserving backup/restore pass
  before activation. The paired service monitor reaches caught-up, and independent
  alert delivery remains qualified.
