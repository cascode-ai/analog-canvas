# MCP Distribution and Updates

Status: `proposed`

Primary owner: `apps/mcp-server`

How the Analog Canvas MCP adapter is released, installed and kept current on
a user's machine. Agent-facing steps are in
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
  minimum its own deployment serves: current (`Agent adapter X`), behind
  (`Version Y is available.`), or below the minimum or refused
  (`must be updated to Y or later.`). The last two offer "Copy update
  message", the browser template
  [`entrypoints/update.md`](../agent/entrypoints/update.md) filled with only
  the origin and manifest URL. The panel cannot start an update: the relay
  has no channel to the adapter.

## Contract

- Manifest format `analog-canvas-mcp-bootstrap-v1` adds optional
  `minimumVersion` (`x.y.z`).
- `ADAPTER_UPDATE_REQUIRED` (HTTP 426, a rejected request that keeps the
  credential) adds `minimumVersion`, `manifestUrl` and `nextAction` to its
  error, and its message alone names the manifest for adapters that read
  nothing else. The editor event `agent.adapter` adds `required`: the relay
  refused `version` below it and nothing paired. Both are in
  [`envelope.ts`](../../packages/agent-adapter/src/envelope.ts).

## Acceptance criteria

The [relay tests](../../worker/agent-session.test.ts), the
[Connect Agent panel tests](../../apps/editor/src/agent/connect-agent-panel.test.tsx),
the [distribution check](../../scripts/check-mcp-distribution.test.mjs) and the
[deploy manifest verification](../../scripts/verify-agent-manifest.test.mjs)
pin these rules.
