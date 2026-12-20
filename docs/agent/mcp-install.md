# Install the Analog Canvas MCP adapter

Use `/api/agent/mcp-manifest.json` from the **exact editor origin**. It owns
the version, runtime requirement, immutable archive, SHA-256 and host setup
commands; no source checkout is needed.

Prefer already-callable tools for the exact origin. Missing tools are normal
on a new machine. Install only with evidence that this conversation's actual
host supports stdio and reads the configuration you can update, or when a
start message asks you to continue through the
[CLI](http-cli.md). Shell/npm,
an executable or a config file alone is insufficient. For an unknown host,
follow the authorized [connection rules](shared/session.md#connection).

Check the Node that will launch the adapter before downloading/executing it.
If it is absent or below the manifest requirement, use raw HTTP only if authorized. Leave
the system runtime unchanged. The generic installation command returns a local
launch object. Use `hosts.codex.command` for a confirmed Codex host. Other
hosts use their documented registration boundary, preserving unrelated settings.

Follow the manifest's verified installation: check
the archive digest before executing; the installer tests stdio readiness
before updating the named host configuration and keeps unrelated settings.
The installer refuses redirects for the manifest and editor-origin archive.
Regional install commands verify the exact archive bytes before loading any
archive code. In Cursor use the resulting local launch for a regional install;
the manifest's legacy launch keeps the permanent release URL.
Every host registers each site under one stable name derived from the exact
origin: the manifest's `name`, its Cursor entry and the installer's
`serverName`. Codex installs update only that origin's registration; for
Claude Code run the installer's `hosts.claudeCode.commands` in order (none
when it is already registered). The installer never edits other origins',
legacy `analog-canvas` or other hosts' registrations: `legacy.registrations`
lists those it can read with their removal or migration commands, and
`legacy.directories` the old version directories. Run those commands, or
re-run with `--prune-legacy`, only when the user asks. It deletes the
directories no configuration in `legacy.hostsRead` (Codex and Claude Code)
names and lists them in `legacy.pruned.deleted`: move another host's
registration of one to the launcher first. Use the name as the host's
resource alias. A running adapter keeps its startup origin; disconnecting or
supplying another Claim does not retarget it, and another site's Claim is
refused (`CLAIM_WRONG_SITE`) naming the bound origin: use the server
registered for the address in the copied connection message. Without
`ANALOG_CANVAS_API_URL` an adapter binds to the overseas site and says so in
`connection_status` (`runtime.apiOriginSource: "default"`) and its
instructions. The launch names the Node that ran the installer (a Homebrew
Node through its formula's `opt` link; re-run to replace a versioned Cellar
path) and a launcher shared by every registration; re-running the installer
switches the origin's version without changing a registration that already
uses the launcher. Preserve old registrations until the new launch is verified.

## Updates and recovery

Read `connection_status` with or without a Web task. A `taskRef` observes an
owned task without selecting or resuming it. Compare `runtime.apiOrigin` and
`runtime.update.processId` with the editor's last report. Each CLI invocation
has its own process. Before pairing, only the client knows its installation.

- Check `running`, `installed`, `offered`, `minimumVersion`, `next`, `staged`,
  `failed` and `remedy`. Missing facts are unknown. A staged version starts
  on the next launch. A failed version stays isolated until repaired.
- Ask before updating when `auto` is off. The installer's `--auto-update off`
  stops background rounds. With authorization use `connection_status({update:true})`
  or `node <launcher> --update` once at the same origin. Wait for pending
  work or `UPDATE_BUSY`. Keep active tasks on the running process.
- For `REPAIR_REQUIRED`, reinstall from verified bytes for this host or
  wait for a higher patch. Older adapters can report `UP_TO_DATE` with
  `failedBefore`. Treat that as a repair request. Never bypass an integrity
  failure. A site rollback leaves a newer installation in place.
- After a minimum-version refusal, verify a compatible launch before resuming
  the same task or connector. Only an unused, valid Claim can be redeemed.
  Follow [session recovery](shared/session.md#after-dispatch) for lost replies.
  Never replay an operation to check startup.

## Optional review Skill

The optional `canvas-review` Skill installs with MCP in one command on a site
serving the verified archive. Use `hosts.codex.reviewCommand` for Codex and
`hosts.claudeCode.reviewCommand` for Claude Code. It goes under
`~/.agents/skills/canvas-review` or `~/.claude/skills/canvas-review`. A later
run, and a launched adapter's update rounds, update a copy the installer
wrote; a Skill it did not write, or one edited since, stays and the
installer stops with `SKILL_PATH_OCCUPIED`. The
MCP registration is per site and the Skill can use any matching registration.
Invoke `$canvas-review` in Codex (or pick it through `/skills` in Codex CLI)
or `/canvas-review` in Claude Code. Supply a source path or paste the netlist. Optionally include
the Cell and Web or image preference. Plain-language requests continue to use
the same MCP workflow.

Configuration success does not mean tools are loaded in this conversation:
verify callable tools and `connection_status({refresh:false})` (version, API
origin). If loading needs a host restart or new conversation, tell the user
once and retain the installation. Before sending a Claim, prefer the
verified CLI when explicitly allowed, then authorized raw HTTP.
Leave host restarts to the user. A local probe is not acceptance: complete
the requested operation.

Installer failures return `ok:false`, `stage`, `code`, a safe `message`,
`nextAction` and bounded `evidence` (HTTP status, system code or runtime facts).
The stage identifies arguments/runtime, manifest, download, integrity,
extraction, local probe, launcher, host configuration or optional Skill setup.
`skill-config` means MCP was registered and the optional Skill needs
attention. `use-http-kit` is a recovery
suggestion subject to the connection request's authorization; `stop` requires
addressing the refusal.

Public network reads allow one extra attempt for transient failures within
their request timeouts. Respect the installer's retry bound rather than
rerunning it in an outer loop. Package-host failure does not imply Editor
failure: the handoff's Kit URL is independently usable. When a browsing tool
fails, an available HTTPS execution tool may still work. If the Editor origin
remains unreachable or HTTP requests cannot run, report that blocker and one
next action. Never include claims, tokens, raw environment dumps or Project
data in diagnostics.

For a new task in Codex or Claude Code, call `open_canvas`: it opens Canvas
in the system browser. Follow the [quickstart](mcp-quickstart.md) for
approval, trusted devices, task references and reconnects. The connector requires Node, the system browser,
and access to the configured Canvas site and relay. Offline drawing uses the
[optional local engine](https://github.com/cascode-ai/analog-canvas/blob/main/docs/agent/local-workspace.md).

For a manual pairing with the human's Claim, connector files and takeovers,
see the [quickstart](mcp-quickstart.md#connect).

The same-origin `/api/agent/kit` supplies the raw HTTP workflow and links its
OpenAPI. It needs neither the adapter package nor Node.
