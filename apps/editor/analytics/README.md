# First-party analytics module

This directory owns the complete Analog Canvas analytics feature: browser
tracking, dashboard UI and styles, world-map data, HTTP routes, and the
Cloudflare Durable Object backend. The host editor only mounts the dashboard,
calls `useVisitStats`, delegates requests to `routeAnalyticsRequest`, and
re-exports the Durable Object class.

The deployed counts live in Cloudflare Durable Object storage rather than in
these source files. For an existing deployment, keep every persistence identity
below unchanged:

- Worker script: `interactive-circuit-maker`
- Durable Object binding: `ANALYTICS`
- exported class: `AnalyticsDO`
- object name: `global`
- visitor cookie: `canvas_vid`
- routes: `/api/track`, `/api/stats`, and `/api/analytics`
- initial SQL migration: production `v1`

Moving or importing the module does not migrate or clear stored counts. Renaming
the Worker, binding, class, or object can select a new empty namespace. The
schema initializer uses `CREATE TABLE IF NOT EXISTS` and never clears existing
rows; schema changes must preserve that rule unless a separately reviewed data
migration and recovery plan exists.

## Backups

- Capture and verify with
  `node scripts/analytics-backup.mjs capture <origin> <private-directory>`.
  Supply the target's `PROJECT_SYNC_TOKEN` in the environment. Use the fixed
  overseas origin `https://analog-canvas-origin.tokenzhang.com` or, on the
  Hangzhou host, `http://127.0.0.1:8792`. Rerun with the same directory to
  resume before expiry. If an incomplete snapshot has expired, capture to a
  new private directory. Run
  `verify <private-directory>` to restore and check the saved parts offline in
  an isolated SQLite database. All snapshots contain visitor hashes and Agent session and project
  hashes, and stay private.
- `POST /api/analytics-sync/backup/v2` freezes all analytics and replication
  tables in one transaction and returns the schema, per-table row counts, and
  the numbered parts with sizes and SHA-256 digests. `GET` on the same path with
  `snapshot` and `part` returns that part's JSON rows. Each part holds at most
  2,000 rows and 8 MiB. The origin retains one snapshot for an hour and reuses it
  on retry. `DELETE` with its `snapshot` releases it early. Release an active
  snapshot before rolling back to a version without v2 cleanup.
- Every backup operation requires the replication peer's `PROJECT_SYNC_TOKEN`
  and skips daily roll-up. The legacy `GET /api/analytics-sync/backup` still
  returns a complete v1 JSON snapshot or 413 above 50,000 rows or 8 MiB. Gallery
  backups do not include analytics.

## The visitor cookie and its limits

Returning visitors are counted with one first-party cookie. Its limits follow
the conditions under which audience-measurement cookies may be set without
asking first:

- `canvas_vid` holds a random id. It is set on a visitor's first counted page
  view, lasts one year, and is never renewed.
- The object stores only a hash of the id, with the last day it was seen. An
  authority retires ids unseen for 372 days, allowing delayed delivery after
  cookie expiry; other stores retain the existing 366-day expiry. The public visitor total is a counter that keeps counting
  deleted ids (`visitor_total`). It starts once from the size of `visitors`.
- The global authority retains seven UTC days of daily visitor hashes for
  delayed regional delivery, then keeps only the daily count. A standalone
  store retains the previous next-day roll-up until explicitly prepared as
  the authority. Undelivered collector records are kept until acknowledged or
  reconciled; see [regional analytics](../../../docs/specs/regional-analytics.md).
- A visit keeps its first source of the day on the server. The retired
  30-minute source cookie `canvas_sid` is expired when a request still
  carries it.
- Do Not Track, Global Privacy Control, or the privacy notice's "Stop
  counting me" (`canvas_optout`, 13 months, set at `/api/track/opt-out`) mean
  no counting and no visitor cookie.

## Page-load times

A counted page load also reports, once, how long it took (#1581): the
document's first byte and when the page was shown (its largest paint, or the
load event where a browser has none), at `POST /api/track/load`. The report
carries no visitor id and sets no cookie; the same rules decide whether it is
counted (same origin, no Do Not Track, Global Privacy Control or opt-out,
no bot). The object keeps only histogram counts per day, country, metric and
bucket (`load_times`), drops days older than the retention window, and the
dashboard shows each country's median and 75th percentile over the last 30
days as bucket upper bounds.

The statistics are only shown as totals. Nothing is shared or combined with
other data.
