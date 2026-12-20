Connect to Analog Canvas at {{origin}}.

1. If Analog Canvas MCP tools are callable, check that connection_status({"refresh":false}) matches this origin exactly, call open_canvas({}) and keep its taskRef. I approve the tab once in the browser; a remembered device opens without a click.
2. No tools? Check Node and install once via {{manifestUrl}}
   Verify SHA-256 before execution. Preserve settings. Don't wait for a restart: run the returned launch (command, args and env) with --http open_canvas and {} on stdin, then make each call that way with its taskRef.
3. Stop and tell me if Node is missing or an origin, identity, digest or signature does not match.

Then tell me Canvas is ready and wait for my request.
