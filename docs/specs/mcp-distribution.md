# MCP Distribution and Updates

Status: `accepted`

Primary owner: `apps/mcp-server`

How the Analog Canvas MCP adapter is released, installed, switched between
versions and kept current on a user's machine. Agent-facing steps are in
[MCP installation](../agent/mcp-install.md); releases and the bootstrap
manifest in
[Agent documentation maintenance](../agent/maintenance.md#mcp-package-release);
pairing in [Web Agent Session](web-agent-session.md).

## Rules

- `config/agent-mcp-distribution.json` may declare `minimumVersion`, at most
  the release `version`; the manifest gives it unchanged, and deploy
  verification requires the served value to match. It rises only with a
  change that drops support for older adapters, never on a schedule.
- The relay refuses a claim or connector resume whose
  `x-agent-adapter-version` is below `minimumVersion` and whose credential
  would succeed, before anything is redeemed, so the Claim and connector stay
  valid. It tells the editor which release it refused. A request without the
  header, or a site with no minimum, is never refused.
- The Connect Agent panel compares the paired release with the release and
  minimum its own deployment serves: current (`Agent adapter X`), downloaded
  (`Version Y is downloaded; new Agent conversations start it.`, from the
  adapter's staged release), behind (`Version Y is available.`), or below the
  minimum or refused (`must be updated to Y or later.`). Behind and below
  offer "Copy update message", the browser template
  [`entrypoints/update.md`](../agent/entrypoints/update.md) filled with only
  the origin and manifest URL. The panel cannot start an update: the relay has
  no channel to the adapter.
- An installation lives under `~/.analog-canvas/mcp`: one launcher, a store
  of bundles named `<version>-<sha12>`, and per-origin `current`/`previous`
  pointers under the origin's server name (`analog-canvas-<16 hex>`).
- Host registrations run the registering Node on the launcher with
  `ANALOG_CANVAS_API_URL`. The launcher loads, in its own process, the bundle
  its origin's `current` names, so stdio passes through unchanged. Without the
  variable it follows the overseas site, as the adapter does.
- The launcher falls back to `previous` only when `current` fails before the
  adapter calls `started()`, which the adapter does once its startup checks
  pass, before it reads a message or runs a command, so no command runs
  twice. Each SHA-256 that fails is kept in the origin's `failed.json` until
  an explicit installation passes both probes. Skip those archives on
  ordinary launches. After fallback acknowledges startup, restore the
  working pointer under the site lock if unchanged. Keep the failed
  installation as `recoveredFrom` for clients that understand it. A higher
  patch preserves the working fallback. Honor existing quarantine on a busy store. Only write failures and
  recovery pointers under the origin lock.
- A running process holds `leases/<pid>.json` in the bundle it uses until it
  exits. After an installation's switch and after every update round that
  may download, the store keeps only bundles that some origin's `current` or
  `previous` names, that a running process leases, or that were placed,
  reused or dropped from `previous` in the last ten minutes; it removes other
  bundles, leftover staging and the leases of exited processes.
- Every update round that may download also brings what all origins share
  up to its origin's `current`, without changing its switch, and records it
  in `shared.json`. That bundle's launcher replaces the installed one when
  its `LAUNCHER_REVISION` is higher, once a copy beside it has started that
  release; one that fails stays out. Each review Skill copy the installer
  wrote and nobody edited takes that release's files, unless the copy came
  from that release or a later one.
- Probes run the launcher with `ANALOG_CANVAS_MCP_PROBE=1`: it starts only
  `current`, with no fallback, lease or failure record.
- Verify the archive and compare installed executables before reuse.
  Replace damaged bundles through staging only when unleased. Discard a
  newly extracted bundle if its direct probe fails. Installations and
  updates serialize on root and origin locks. Refuse installer downgrades
  (`DOWNGRADE_REFUSED`) and leased repairs (`BUNDLE_IN_USE`).
- The installer probes the bundle, then the launcher with the origin, before
  any registration changes. A failed launcher probe restores the previous
  launcher and pointers (`LAUNCHER_PROBE_FAILED`).
- Installing makes the release `current` and the one it replaces `previous`;
  reinstalling the current release moves no pointer. An explicit installation
  clears that release's load failure. A launcher with a higher
  `LAUNCHER_REVISION` than the bundle's stays.
- Installing over a registration that already runs the launcher edits no
  host configuration. Codex's registration is edited in place with a backup.
  Claude Code's user configuration is only read: the installer returns the
  commands that register the launcher, removing a different launch first.
- After registering, the installer reads both configurations and reports,
  without editing them, every Canvas registration (Claude Code's user and
  local scopes; no variable means the default site) under a name other than
  the origin's server name (`legacy-name`, such as the single-site
  `analog-canvas`), for another origin (`other-origin`) or not yet running the
  launcher (`not-launcher`), with the commands that remove or migrate it.
- It also reports the count and size of pre-launcher
  `<version>-<sha12>-<uuid>` directories. Only `--prune-legacy` deletes them,
  skipping each directory whose name appears in either configuration; a
  configuration that exists but cannot be read deletes nothing.
- An adapter the launcher started updates its own origin: once after
  initialize (never blocking the host), every six hours, and when `connect`
  reads a newer manifest. A round, under the origin's
  lock (skipped while another process holds it; taken over once its holder
  has exited, and in any case after ten minutes): reads the
  manifest refusing redirects; needs a version above `current` with no
  `failed.json` entry and a `requirements.node` this Node meets; downloads
  the archive as the installer does (on this origin without redirects, or
  the pinned GitHub release asset; the installer's size cap);
  checks the SHA-256 before running any archive code; stores and probes the
  bundle with this Node; then writes `previous`, then `current`. It never
  clears `failed.json`. The running process keeps its version. An update
  trusts the origin's manifest as a first install does.
- `ANALOG_CANVAS_MCP_AUTO_UPDATE=off` in the registration stops background
  rounds; `connect` still reports `outdated`. A process that exits after one
  command (`--http`) checks without downloading. Probes run with the switch
  off. The status report includes the last outcome.
- `connection_status({update:true})` and `<launcher> --update` run one full
  round now in any process, whatever the switch says; an adapter the launcher
  did not start answers `LAUNCHER_ABSENT` with the install step.
  `upgrade.update` names that call first; the Agent asks the user first when
  updates are off.

## Release compatibility

- A release supports the current and immediately preceding stable client
  through activation and rollback, subject to the declared minimum. Test both
  against the [release gates](../agent/maintenance.md#mcp-package-release).
  Explicitly document a break before raising the minimum. Keep legacy
  resource URIs and Kit paths usable. With competing supplies the 0.17.161
  Headless engine warns with `IDEAL_OPAMP_SUPPLY_AMBIGUOUS`. The current
  engine blocks with `MISSING_BLOCK_SUPPLY`. Bind the supply explicitly.
- Promotion publishes the accepted candidate's tested bytes, checksums,
  bootstrap record and `mcp-candidate.json`. The declaration pins the latter
  with `release.evidenceSha256`. Its asset hashes cover the archive, Headless,
  [plugin interfaces and goldens](plugins.md), sums and bootstrap. The site
  serves the archive and `/downloads/mcp/interfaces-<version>.json`.
- Trust the protected source, candidate run and reviewed digests. A digest
  from the serving origin provides no independent identity proof. Signing,
  key rotation, revocation and signed-client migration remain with
  [#2811](https://github.com/cascode-ai/analog-canvas/issues/2811). Keep
  signing isolated from build, promotion and deployment. Preserve an
  applicable verified signature alongside its archive.
- A site may activate only after publication and compatibility checks.
  On failure keep or restore the last verified deployment. A rollback
  changes the offer only. Running tasks stay on their loaded client and
  newer installations stay installed. Recover with a higher compatible
  patch. Report adoption only when observed through a client's running
  version or an authenticated pairing. Updates may be disabled.

## Contract

- Manifest format `analog-canvas-mcp-bootstrap-v1` adds optional
  `minimumVersion` (`x.y.z`).
- `ADAPTER_UPDATE_REQUIRED` (HTTP 426, a rejected request that keeps the
  credential) adds `minimumVersion`, `manifestUrl` and `nextAction` to its
  error, and its message alone names the manifest for adapters that read
  nothing else. The editor event `agent.adapter` adds `required`: the relay
  refused `version` below it and nothing paired. Both are in
  [`envelope.ts`](../../packages/agent-adapter/src/envelope.ts).
- `origins/<server name>/current.json` and `previous.json`:
  `{version, sha256}`. The recovered current pointer adds
  `recoveredFrom?: {version, sha256}`. `failed.json`: `[{version, sha256, reason, at}]`.
- While an adapter runs under the launcher, `globalThis.analogCanvasLauncher`
  is `{revision, root, origin, serverName, loaded: {pointer, version, sha256},
fallback?: {from: {version, sha256}, reason}, started()}`.
- Release archives carry `package/bin/analog-canvas-launcher.mjs` beside the
  adapter.
- The installer result adds `bundle {path, reused}`,
  `launcher {path, revision, replaced}`, `pointer {current, previous?}` and
  `hosts.claudeCode {registration: missing|current|replace|unknown, commands}`
  and `legacy {registrations, directories, pruned?}`: each registration is
  `{host: claudeCode|codex, name, project?, kind, origin, version?, launcher,
commands}` with commands to run in order,
  `directories` is `{count, bytes, referenced}` before pruning and `pruned` is
  `{count, bytes, failed, skipped?: "HOST_CONFIG_UNREADABLE"}`. Its flags add
  `--prune-legacy` and `--auto-update on|off`, which writes the switch
  (omitted, a registration keeps its own); its failure stages add `launcher`.
- An update round answers `{code, current?, offered?, minimumVersion?, failedBefore?, message}`,
  `code` one of `UPDATED`, `UP_TO_DATE`, `UPDATE_AVAILABLE` (check only),
  `REPAIR_REQUIRED`, `UPDATE_BUSY`, `LAUNCHER_ABSENT`, `NODE_VERSION_UNSUPPORTED`,
  `PACKAGE_INTEGRITY_FAILED`, `UNEXPECTED_REDIRECT`,
  `MCP_PROBE_FAILED`, `MANIFEST_FETCH_FAILED`, `MANIFEST_INVALID`,
  `PACKAGE_DOWNLOAD_FAILED`, `PACKAGE_EXTRACTION_FAILED` or `UPDATE_FAILED`
  (the switch itself failed). `--update` exits 0 on `UPDATED` and `UP_TO_DATE`.
  `update.lock` at the root and in `origins/<server name>/` holds each lock as `{token, pid, at}`
  and `update.json` `{lastCheck: {at, code, offered?, minimumVersion?}}` the last round.
- The root's `shared.json` is `{at, launcher?: {revision, replaced},
skills?: [{path, status: current|updated|occupied|failed}]}`; `launcher`
  appears when the bundle offered a higher revision, and `occupied` is a
  copy edited since or not the installer's.
- A review Skill copy holds `.analog-canvas-skill.json`
  `{format: "analog-canvas-skill-v1", name, files: {<path>: <sha256>},
version?}`.
- `connection_status` observes without updating, adopting tasks, resuming
  connectors or changing task order. A task reference adds the owned
  task's observation or its unavailable state. Only `update:true` adds
  the explicit round result, even during approval or after refusal.
- `runtime.update` (`runtime` on `--update`) identifies the process with a
  random `processId`, launch origin, `auto`, `launcher` and `running`. When
  known it gives `installed`, eligible `current`, `next`, `staged`, latest
  quarantined `failed`, `offered`, `minimumVersion`, `pending`, `remedy`,
  `lastCheck`, `lastFallback` and `shared`. The previous working version
  remains usable during rollback. A failed offer returns `REPAIR_REQUIRED`.
- Claim and resume send a usable switch as `x-agent-adapter-staged` and
  optional `x-agent-adapter-state` JSON (processId, auto, installed, next
  and failed versions only). The editor shows the last `agent.adapter`
  report against its own site's offer and minimum. Before pairing only a
  refused attempt identifies a client. Older peers may omit this metadata.
- After an update, report the same headers on `POST …/sessions/{id}/adapter`
  using only a held bearer. Require status access, matching process and
  running version. This best-effort report never renews or takes over a
  pairing. Delivery failure cannot undo the update.

## Acceptance criteria

The [relay tests](../../worker/agent-session.test.ts), the
[Connect Agent panel tests](../../apps/editor/src/agent/connect-agent-panel.test.tsx),
the [distribution check](../../scripts/check-mcp-distribution.test.mjs), the
[deploy manifest verification](../../scripts/verify-agent-manifest.test.mjs),
the [launcher tests](../../apps/mcp-server/src/launcher.test.ts), the
[installation tests](../../apps/mcp-server/src/installation.test.ts), the
[updater tests](../../apps/mcp-server/src/updater.test.ts) and the
release smoke (`scripts/mcp-release-smoke.mjs`) pin these rules.
