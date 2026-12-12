Update the Analog Canvas MCP adapter for {{origin}}.
The Editor reports that this site has a newer adapter release. Manifest: {{manifestUrl}}

1. If the MCP server for this exact origin is callable and `connection_status` accepts `update`, call `connection_status({"update":true})` and follow its result.
2. Otherwise rerun the manifest's installer for this host as on first installation: check Node, verify SHA-256 and preserve unrelated settings.
3. Report the installed version. It takes effect in a new Agent conversation, with no host restart; resume the same taskRef or matching saved connector. Use a Claim only if unused and still valid.

Stop on integrity/identity failures.
