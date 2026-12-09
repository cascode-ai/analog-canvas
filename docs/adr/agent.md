# Agent and Resource Boundaries

Status: `accepted`
Owners: `packages/agent-adapter`, `packages/agent-client`, `apps/mcp-server`, `worker`

Agents make revision-bound semantic edits through the
[Agent API](../specs/agent-api.md) against the live browser, which is
authoritative under [web-session authorization](../specs/web-agent-session.md).
MCP is an Agent-side adapter; File, Simulation and Project are scoped sibling
resources, not other Circuit mutation paths.

- Typed edits share human validation and undo; revision guards make retries
  safe. MCP stays outside the domain; one generator distributes canonical
  sources from the [distribution registry](../agent/distribution.json).
- Browser authority keeps the real open Project and a human decision, at the
  cost that the browser must be reachable. A circuit grant gives no filesystem
  or shell access.
- That decision is one approval per task, or a standing trust a signed-in user
  gives one local installation, whose
  [tasks](../specs/web-agent-session.md#pairing) then open without a click and
  act as that account with a once-approved task's scopes. The trust boundary
  is the same OS user plus one explicit choice by the signed-in account,
  revocable at any time. A click when a task starts does not guard what the
  task does later, so granting less by approval kind would add tabs, not
  protection.
