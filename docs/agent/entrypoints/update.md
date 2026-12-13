Check the Analog Canvas MCP adapter for {{origin}}.
Manifest: {{manifestUrl}}

1. Read `connection_status` and match the exact origin. Keep the current process and taskRef. Check `runtime.update`. Ask before updating if automatic updates are off.
2. If a newer version is needed, call `connection_status({"update":true})` once. Wait on a busy installation. For REPAIR_REQUIRED, LAUNCHER_ABSENT or a legacy client without a usable update result, use this host's verified installer once. Preserve settings. Stop on identity or integrity failure.
3. Report running and next usable versions. Leave the host running. In a new conversation verify the loaded version and resume the same taskRef or matching saved connector. Use a Claim only if unused and still valid.
