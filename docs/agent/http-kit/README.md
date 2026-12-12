# Analog Canvas Agent Kit

## First read without installation

Use only with HTTP permission, on the copied HTTPS origin (HTTP only on
loopback). A read-only fetcher cannot pair. Keep secrets out of files, URLs
and logs. Disable redirects. Send JSON with `Content-Type: application/json`.

1. Generate a private random UUID. POST the copied Claim JSON unchanged
   to `/api/agent/claims` with `x-agent-redemption` set to that UUID.
   If the reply disappears, follow [session recovery](../shared/session.md#after-dispatch).
2. Require success and a matching `sessionId` (Claim prefix). Keep
   `agentToken` in memory and `connectorToken` only in private credential
   storage. Check `scopes` and choose an authorized `documentIds` entry.
3. POST these bodies in order to `/api/agent/sessions/{sessionId}/circuit`
   with `Authorization: Bearer <agentToken>` and the returned
   `x-agent-context` (initially `contextRevision`). Substitute a fresh UUID
   per read and the selected Cell ID. Require `ok:true` at each step.

```json
{ "apiVersion": "3.0", "requestId": "<uuid>", "operation": "capabilities" }
```

```json
{
  "apiVersion": "3.0",
  "requestId": "<uuid>",
  "operation": "snapshot",
  "projection": "bootstrap",
  "documentId": "<cell>"
}
```

Confirm `context.project`, `context.document` and its revision, and the
Snapshot response headers `x-agent-workspace` and `x-agent-context`.
For further operations use [API usage](../api-usage.md) and search the
origin's `/api/agent/openapi.json` by operation. Read `AGENTS.md` for the
operating boundary and `skills/icm-circuit-session/SKILL.md` for task guidance.
