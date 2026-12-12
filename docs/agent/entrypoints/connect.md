Connect to Analog Canvas at {{origin}}.
Claim: {{claim}}

I authorize MCP first. Before sending the Claim I allow the verified same-package CLI, then raw HTTP. MCP-only excludes both. Stop on origin, identity, digest or signature mismatch.

1. Call connection_status({"refresh":false}). Match runtime.apiOrigin exactly. Use connect once with Claim JSON. New Web task? Use open_canvas and keep taskRef. Resume only your saved connector via connect (takeover).
2. Missing tools? On a confirmed stdio host check Node and install once via {{manifestUrl}}
   Verify SHA-256 before execution. Preserve settings. Check startup, registration, then callable tools. No Node changes or host restart.
3. Tools unloaded? Keep installation. Set ANALOG_CANVAS_API_URL to this origin, ANALOG_CANVAS_MCP_CONNECTOR and ANALOG_CANVAS_TASK_DIR to fresh private absolute paths per task. Use --http batch with {"tool":"connect","args":<Claim JSON>} on stdin. Check each reply before continuing.
4. No usable package/runtime? Follow Kit README at {{kitUrl}}
   Report missing secure HTTPS POST or secret handling. Retry public GETs once at most.

Keep secrets private and Editor open (loopback on its computer). After sending, keep client and origin. Lost Claim reply? Resume only its connector or use the same redeemer within 2 minutes. Reconcile lost writes via activity and effects. Report client and stage. Confirm Project, working copy, Cell, revision and grants from context or a fresh same-session read.
