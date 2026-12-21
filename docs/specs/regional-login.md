# Regional Login

Status: `accepted`

Primary owner: Auth. Regional login is opt-in.

The overseas account authority authenticates users; a regional session store
serves local authorization. Resource replication is owned by
[regional data synchronization](china-regional-identity-sync.md).

## Rules

- Preserve the authority's user ID and provider separation. Only the authority
  registers users, links identities and changes roles. Email equality never
  merges accounts. Domestic acceptance probe IDs are disposable.
- Provider secrets and provider callbacks stay at the authority. A shared browser
  domain requires a distinct fixed `transportOrigin` for authority traffic. The
  domestic entry proxies only the method/path pairs in
  `isRegionalAuthorityBrowserRoute`. Regional start/callback always reach the
  domestic store, even through the overseas entry. The authority recognizes only its configured transport alias
  and preserves the browser Origin check. Forwarded headers grant no trust.
- A region uses its own AUTH storage and HttpOnly host-only
  `icm_regional_session`; overseas retains `icm_session`. Behind one shared
  browser origin, the regional cookie takes precedence when present; an invalid
  regional session never falls back to a different native actor. Authentication
  reads and account commands follow that cookie's owning store through a narrow
  authenticated peer endpoint. Ordinary requests at the session's own region
  stay local; changing entry can require a cross-border identity lookup, without
  proxying the business operation itself. Successful explicit native sign-in
  clears the previous regional cookie. The editor recognizes `central`
  with the local `loginUrl` `/api/auth/regional/start`; overseas provider choices
  stay intact.
- Sign-out ends both presented browser sessions and the pending handoff, not
  other devices. It reports success and clears cookies only after every involved
  store confirms. Partial failure preserves the credentials for an idempotent
  retry and is shown on the Account page; a revoked local session never resumes
  authorization while waiting for its peer. Removing a regional session also
  revokes its authority grant and derived action capabilities. A durable pending
  revocation survives restart and is retried by the session alarm.
- Regional sign-in lists the authority's enabled GitHub, Google and email
  methods. Choosing a method starts that authentication even when an authority
  session exists; only an explicit continuation reuses the current account.
  Signed-in users have the same account-name entry as overseas, without an
  additional regional Switch account link. Changing accounts uses the account
  page's ordinary sign-out and sign-in flow. Successful
  authentication uses the authority's ordinary browser session and returns to
  the original regional page; provider identities remain separate.
- Handoff codes are short-lived, single-use, browser-bound and redeemable only
  by the configured client with its verifier and service credential. A lost
  redemption response requires restarting login. The starting region binds a
  same-origin page continuation to the pending handoff; callbacks cannot change
  it. External and API continuations fall back to `/`. Returning to the editor
  preserves its browser-local workspace under the existing recovery contract.
- At the owning entry, ordinary `sessionUserOf()` calls read local state without network I/O. Its
  `SessionUser | null` shape remains unchanged. Local authority-originated flags
  are never inferred from email or granted by a resource store.
- Account operations use the explicit `isRegionalAccountRoute` allowlist on
  both peers. The regional entry checks the browser origin and active local
  session; the authority revalidates its grant and runs existing account
  permission checks. Browser-supplied identities, headers and source cookies
  never establish the delegated actor. Responses refresh the local identity;
  a session generation fences stale renewal responses. Account operations for
  one regional session run in order and revalidate the current lease when they
  begin. Local reads and logout do not wait for that queue; logout rejects
  pending responses and queued operations. Account
  operations require authority connectivity. RPC requests are size-bounded;
  successful account results retain the existing account API's listing range.
- API token management keeps its session checks: a person's own session manages only its own tokens.
  Import-token lookup uses only the internal AUTH binding and an authenticated
  authority RPC; it creates no session or lease and caches no authorization.
  Invalid/revoked tokens yield no user; resource owners still enforce `isOwner`
  and the import-only scope.
- Regional AI switching changes only the authority grant's effective subject;
  the regional cookie selects that same subject through either entry. It never
  replaces the separate native browser session. A live administrator
  session remains the original actor; an overseas AI handoff also requires its
  live original-actor cookie. Regional projections retain that actor's ID and
  display name in `switchedFrom`. Resource permissions, ownership and quotas
  use the effective user, never the actor's administrative privileges. Switching
  and returning recheck authority permissions; local authorization pauses until
  the transition is confirmed. Renewal recovers a lost transition reply after
  restart but cannot revive a logged-out session. Unbound legacy AI grants fail
  closed and require a new handoff.
- Requested rejection emails use the internal AUTH binding and the exact
  `isRegionalSecurityRoute` allowlist; the browser cannot invoke this service
  capability. A transport failure reports unavailability, never successful
  delivery.
- The authorization lease (30 minutes) and renewal interval (30 seconds) are
  defined in the [protocol module](../../worker/regional-auth-contract.ts).
  Login and authenticated use open a five-minute activity window. During that
  window alarms renew every interval. Idle sessions wait for the next use,
  including sessions created before the activity window was introduced.
  Provider discovery and automatic simulation-progress polls never open the
  window. An idle poll waits for foreground use. Returning requests share one
  authority renewal per session generation before receiving an identity.
  Gallery mutations, destructive operations and administrative actions check
  the authority even within the activity window, with a check initiated after
  the operation arrives. Ordinary active Cloud Project
  saves keep their local lease and ownership checks. A transport failure during
  revalidation returns unavailability and preserves the login for a later
  request. A revoked grant cannot authorize a write. A failed renewal never
  extends a lease.
  Production must qualify alarm capacity and clock synchronization before
  enabling this profile.
- Authority logout, session expiry or account disappearance stops renewal;
  prior leases expire within their bound. This protocol adds no
  global-disable feature.
- Identity lookup establishes an owner exists; it does not authorize a browser
  to read that owner's resources or allocate another quota. Unknown identities
  wait for reconciliation. Resource ownership, quotas and resource deletion
  remain the data worker's responsibility.
- A missing identity is distinct from a deleted ID. Only the authority's
  explicit deletion record permits erasure. The deleted ID is never reassigned.
- With Project and publication replication configured, set
  `accountDeletion: true` in both regional Auth configs after both peers
  support the deletion feed and erased Project receipts. Settings discovers
  support through providers. Deletion covers the entire copied scope as defined
  in [Regional Cloud Projects](regional-projects.md#rules).

- Failed sign-in discovery never discards a confirmed session. Until valid
  provider settings are available, account deletion remains disabled; account
  navigation and the confirmed identity remain visible.
- Session cookies, pending verifiers and authority grants stay in regional
  private storage; they are excluded from resource replication. Store credentials
  outside source and logs. Recovery from a stale session-store backup must
  invalidate its pending handoffs and sessions before accepting traffic.

## Account deletion

- A same-origin, signed-in confirmation on `POST /api/auth/account/delete`
  starts one durable job. The authority revokes sessions, grants, handoffs and
  keys in the same transaction. Local leases expire within their existing bound
  if a region is unreachable. China applies explicit revocation before
  acknowledging its cleanup.
- Supply a random UUID v4 `requestId` with `confirm: "delete-account"`. The same
  receipt can check progress using `{requestId, statusOnly: true}` on that path
  after sign-out. HTTP 202 reports pending cleanup and 200 reports completion
  in both regions. The authority stores only the receipt digest. During
  Project expansion, an existing overseas tab sending the old confirmation
  for a newly coordinated account receives a generated receipt.
- The scheduled job retries local stores and the existing Arena unlink. China
  pulls the ordered authority feed through the fixed transport, with the Auth
  service credential, and acknowledges only after its stores commit. A lost
  reply is safe to repeat. Each tick first clears every waiting account's
  publications, likes, reviews and Projects, then erases long Project journals
  within a time budget; the job stays pending until its journal is erased.
  Keep the authority deletion ledger across restores.
  See [backup retention](../gallery-backup.md) and
  [regional recovery](../deployment.md#point-in-time-recovery).

## Contract

The same [configuration shape](../../worker/regional-auth-contract.ts) pins
browser authority origin, client origin and a separate shared client secret.
Optional `transportOrigin` pins the backend independently of browser routing;
without it, the two browser origins must differ. Server exchanges never follow
transport redirects. Set
`AUTH_REGIONAL_AUTHORITY` only on the authority and `AUTH_REGIONAL_CLIENT` only
on `RegionalSessionDO`. Invalid or absent configuration keeps the new surface
closed. HTTPS is required except explicit loopback acceptance origins. No
production bindings, migrations or credentials are activated by this change.

| Endpoint                                         | Caller and result                                                                                                                        |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Regional `GET /api/auth/regional/start`          | Browser; starts a bound handoff to the authority.                                                                                        |
| Authority `GET /api/auth/regional/authorize`     | Browser; reuses existing login, then returns a code and state to the configured regional callback.                                       |
| Regional `GET /api/auth/regional/callback`       | Browser; verifies state and redeems the code server-side, then establishes a regional session.                                           |
| Authority `POST /api/auth/regional/exchange`     | Authenticated region; `{code, verifier}` → `{user, grant, expiresAt}`.                                                                   |
| Authority `POST /api/auth/regional/renew`        | Authenticated region; `{grant}` → `{user, expiresAt}`.                                                                                   |
| Authority `POST /api/auth/regional/identities`   | Authenticated importer. Each of up to 100 requested IDs is `found` with its user, `deleted` or `missing`.                                |
| Authority `POST /api/auth/regional/deletions`    | Authenticated region. `{after}` reads one ordered job as `{version: 1, job}`. `{acknowledge: sequence}` records completed China cleanup. |
| Authority `POST /api/auth/regional/account`      | Authenticated region; `{grant, method, path, body}` → `{result: {status, body}, user, expiresAt}` for the exact account allowlist.       |
| Authority `POST /api/auth/regional/owner-token`  | Authenticated region; `{token}` → `{user, credential}` or 401 (`token-expired` past its term) for API-token routes and `whoami`.         |
| Authority `POST /api/auth/regional/device-token` | Authenticated region; `{method, body}` issues or revokes a remembered device's tokens → `{result: {status, body}}`.                      |
| Authority `POST /api/auth/regional/security`     | Authenticated region; `{path, body}` for the exact internal notification operation → `{result: {status, body}}`.                         |
| Regional `GET /api/auth/me`                      | Browser; `{user, authorization: "active" \| "expired" \| "anonymous"}`.                                                                  |

Authority POSTs require `Authorization: Bearer <client secret>` over the pinned
HTTPS endpoint; no CORS grant is issued. They accept bounded JSON bodies.
`POST /api/auth/regional/providers` accepts `{}` and returns the authority's
enabled provider flags. Regional discovery reads these through the fixed
transport; unavailability hides method shortcuts but retains the chooser.
Security RPCs preserve executed handlers' status and body inside `result`;
transport success does not imply operation success.
Unauthorized/invalid grants return 401, malformed requests 400, disabled routes
404 and wrong origins 421. Resource callers consume the trusted internal AUTH
binding rather than accepting browser-supplied user IDs or service credentials.
The same client credential authorizes identity lookup; it is not a global
Cloudflare management token. This implementation admits one configured client.

Deletion on the account RPC returns its progress result without a session
lease. A receipt can query progress without a grant.

## Acceptance criteria

- [Auth HTTP tests](../../worker/auth.test.ts) exercise real isolated stores:
  same identity after handoff, browser binding, single use, expiry, trusted
  destinations, authenticated lookup, local-only reads, background role refresh,
  outage expiry and authority-session revocation.
- Existing overseas provider, session and Arena handoff tests remain valid with
  the new authority configuration absent.
- Real provider/browser routing, runtime alarm load and resource integration are
  deployment acceptance gates; synthetic HTTP tests do not certify them.
