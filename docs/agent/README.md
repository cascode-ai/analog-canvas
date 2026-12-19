# Agent documentation: consumers and distribution

All hand-authored Agent guidance lives here. The runtime [registry](distribution.json)
declares each document's consumers, task, reading load, required dependencies
and destinations; the generated [report](distribution.generated.json) records
source and output hashes as evidence, not a second registry. Edit and release
rules: [maintenance](maintenance.md).

| Consumer                         | Task                                       | Entry                                                                    | Task-selected guidance                                                                                                                               | Delivery                             |
| -------------------------------- | ------------------------------------------ | ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| Setup Agent                      | Install and verify callable MCP            | [Connection message](entrypoints/connect.md)                             | [Installation](mcp-install.md), host manifest                                                                                                        | Browser copied message               |
| Starting Agent                   | Install if needed, then open a Canvas task | [Start message](entrypoints/start.md)                                    | [Installation](mcp-install.md), [quickstart](mcp-quickstart.md#open-a-canvas-task)                                                                   | Browser copied message               |
| Updating Agent                   | Update an outdated MCP adapter             | [Update message](entrypoints/update.md)                                  | [Installation](mcp-install.md), host manifest                                                                                                        | Browser copied message               |
| Codex / Claude Code review Skill | Start a circuit review explicitly          | [Canvas review skill](skills/canvas-review/SKILL.md)                     | MCP quickstart and review tools                                                                                                                      | Opt-in from the verified MCP archive |
| MCP circuit Agent                | Inspect, author, render                    | [Quickstart](mcp-quickstart.md)                                          | [Authoring](shared/authoring.md); [MCP tools](mcp/tools.md); workflow, recovery, knowledge                                                           | MCP resources and tool descriptions  |
| MCP simulation Agent             | Save, run, measure, hand off               | [Quickstart](mcp-quickstart.md)                                          | [Simulation calls](mcp/simulation.md); [details](mcp/simulation-reference.md), [Specs](simulation-specs.md), [handoff](simulation-result-handoff.md) | MCP resources                        |
| Raw HTTP Agent / integrator      | Claim, resume, request, retry              | [Kit README](http-kit/README.md)                                         | [Boundary](http-kit/AGENTS.md), [API usage](api-usage.md), OpenAPI, [examples](examples.md)                                                          | `GET /api/agent/kit`                 |
| Shared-client CLI Agent / script | Call tools without an MCP host             | [CLI](http-cli.md)                                                       | Authoring, `--http list-tools`, `--http resource`                                                                                                    | Same package and registry as MCP     |
| Batch Agent / script             | Draw without a browser                     | [Local workspace](local-workspace.md), [batch drawing](batch-drawing.md) | MCP or CLI guidance, no pairing or simulation                                                                                                        | MCP release assets (`--local`)       |
| Product maintainer               | Change, verify, release guidance           | [Maintenance](maintenance.md)                                            | Root rules, code contracts, release docs                                                                                                             | Repository only                      |

An entry is a starting point; `load` (`entry`, `required`, `on-demand`) is a
distribution role, never a permission gate.

The [connection rules](shared/session.md#connection) distinguish Web tasks,
Claims, saved connectors and the fallbacks authorized by each handoff.
Installation and host loading are separate milestones; [installation](mcp-install.md)
covers their evidence. CLI shares MCP's client and Node requirement; raw HTTP
implements its own lifecycle without the package.

## Authority

- `distribution.json` is the only runtime registry. The opt-in Codex Skill
  is packaged as a host entrypoint and reads guidance through MCP.
- Shared authoring, session, Specs and handoff are topic authorities; channel
  guides map them to calls without redefining policy.
- Tool schemas, edit validation and symbol facts are code-owned; prose cannot
  redefine pins.
- Knowledge cards are evidence aids, not classifiers. Drawing review cannot
  establish electrical correctness without simulation evidence.
- Each source has one address. On MCP a link's `#anchor` becomes the
  `?section=` of its heading; generation fails when no heading matches.
- [Local workspaces](local-workspace.md) and [batch drawing](batch-drawing.md)
  are repository-only. Runtime guides cannot link to undistributed documents:
  generation fails instead.
