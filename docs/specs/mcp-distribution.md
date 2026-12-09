# MCP Distribution and Updates

Status: `proposed`

Primary owner: `apps/mcp-server`

How the Analog Canvas MCP adapter is released, installed, switched between
versions and kept current on a user's machine. Agent-facing steps are in
[MCP installation](../agent/mcp-install.md); releases and the bootstrap
manifest in
[Agent documentation maintenance](../agent/maintenance.md#mcp-package-release);
pairing in [Web Agent Session](web-agent-session.md).

## Rules

- Publish MCP signs each release identity with Ed25519, only in a
  `package_only` run's `sign` job. That job alone has the
  `mcp-release-signing` environment, whose `MCP_RELEASE_SIGNING_KEY` no other
  job or workflow reads, and it installs nothing and runs Node built-ins only.
  The candidate artifact carries `mcp-release-signature.json`;
  `--from-ci-artifact` records it in `release.signature`. A local `--stamp`
  leaves the release unsigned.
- `config/mcp-release-keys.json` lists the accepted public keys; each
  bundle compiles them in. The distribution check fails unless the declared
  signature verifies with a listed key, so an unsigned or altered version,
  SHA-256 or signature never reaches a deploy. A key rotates through a
  release signed by the old key that lists the new one; the check accepts
  any listed key, so review enforces that order.
- The manifest gives the declared signature unchanged, and deploy
  verification requires the served value to match. `minimumVersion` is not
  signed. A signature protects only updates an installed adapter runs; a
  first install or a rerun manifest command still trusts the origin.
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
  minimum its own deployment serves: current (`Agent adapter X`), behind
  (`Version Y is available.`), or below the minimum or refused
  (`must be updated to Y or later.`). The last two offer "Copy update
  message", the browser template
  [`entrypoints/update.md`](../agent/entrypoints/update.md) filled with only
  the origin and manifest URL. The panel cannot start an update: the relay
  has no channel to the adapter.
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
  an explicit installation of it; `current` keeps naming it.
- A running process holds `leases/<pid>.json` in the bundle it uses until it
  exits; removing unused bundles skips leased ones.
- A bundle is extracted once per archive SHA-256 through a staging directory
  renamed into place. A bundle that fails its probe is removed.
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

## Contract

- Manifest format `analog-canvas-mcp-bootstrap-v1` adds optional
  `minimumVersion` (`x.y.z`) and
  `signature: {algorithm: "ed25519", keyId, value}`. `value` is the base64
  Ed25519 signature of the UTF-8 text
  `analog-canvas-mcp-release-v1\n<version>\n<archive sha256>\n`; `keyId`
  is the first 16 hex digits of the SHA-256 of the key's SPKI DER.
- `--verify-release` checks the manifest on stdin with the bundle's keys
  and prints `{ok: true, version, keyId}` or
  `{ok: false, code: "SIGNATURE_INVALID", message}` (exit 1).
- `ADAPTER_UPDATE_REQUIRED` (HTTP 426, a rejected request that keeps the
  credential) adds `minimumVersion`, `manifestUrl` and `nextAction` to its
  error, and its message alone names the manifest for adapters that read
  nothing else. The editor event `agent.adapter` adds `required`: the relay
  refused `version` below it and nothing paired. Both are in
  [`envelope.ts`](../../packages/agent-adapter/src/envelope.ts).
- `origins/<server name>/current.json` and `previous.json`:
  `{version, sha256}`. `failed.json`: `[{version, sha256, reason, at}]`.
- While an adapter runs under the launcher, `globalThis.analogCanvasLauncher`
  is `{revision, root, origin, serverName, loaded: {pointer, version, sha256},
fallback?: {from: {version, sha256}, reason}, started()}`.
- Release archives carry `package/bin/analog-canvas-launcher.mjs` beside the
  adapter.
- The installer result adds `bundle {path, reused}`,
  `launcher {path, revision, replaced}`, `pointer {current, previous?}` and
  `hosts.claudeCode {registration: missing|current|replace|unknown, commands}`;
  its failure stages add `launcher`.

## Acceptance criteria

The [relay tests](../../worker/agent-session.test.ts), the
[Connect Agent panel tests](../../apps/editor/src/agent/connect-agent-panel.test.tsx),
the [distribution check](../../scripts/check-mcp-distribution.test.mjs), the
[signer](../../scripts/mcp-release-sign.test.mjs),
[Publish MCP workflow](../../scripts/mcp-release-workflow.test.mjs) and
[`--verify-release`](../../apps/mcp-server/src/verify-release.test.ts) tests,
the [deploy manifest verification](../../scripts/verify-agent-manifest.test.mjs),
the [launcher tests](../../apps/mcp-server/src/launcher.test.ts), the
[installation tests](../../apps/mcp-server/src/installation.test.ts) and the
release smoke (`scripts/mcp-release-smoke.mjs`) pin these rules.
