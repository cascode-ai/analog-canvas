# Daily Project journal maintenance

Run the oneshot on the domestic host. There is no second host in the daily
path. An off-host disaster rehearsal remains a separate exercise. Keep all
archives, raw logs and credentials on trusted systems.

## Install

- Use the reviewed checkout to install `project-checkpoint.py`,
  `cloud_coverage.py` and `maintenance.py` together in a root-owned
  `/opt/analog-canvas/operations/project-journal` directory. Never execute
  files writable by the serving account as root. Check the Node path in the
  unit against the trusted runtime used by the release.
- Install the overseas Project admin token as a host-encrypted systemd
  credential named `overseas-admin` at the path in the service, mode 0600.
  Supply the token on stdin. The local tokens and fixed peer origin come
  from the existing root-owned formal configuration. Never send the
  credential to a page or a log.
- Create `/var/lib/canvas-cn-journal-health` as root, mode 0755. Install the
  service and timer in `/etc/systemd/system` and `journal-health.conf` in
  `canvas-cn-sync-alert.service.d/` after the regional alert update lands.
  Reload systemd, run the service once and check its result before enabling
  the timer. A pass may reclaim eligible payloads. The timer yields between
  bounded passes and takes no release lock while reading the archive.
- Stop the timer to pause new passes. Let any active request finish. To
  uninstall, remove the timer and alert drop-in, reload systemd and keep
  the private evidence. Never discard an unresolved batch on rollback.

## What counts as covered

The latest sealed daily archive must be under 26 hours old. The local
Alibaba Cloud Backup client must record an acknowledged, completed ECS file
snapshot for this instance after sealing. Check the root scan, exclusions,
missing paths, totals and retention. This is client evidence of coverage.
It does not attest a cloud download or a successful recovery on another
machine. Unknown log formats and rotated evidence fail closed.

In a private temporary directory, verify the digest, archive structure,
SQLite integrity, Project positions, operation format, indexed blob
checksums and resident Agent references. Count unreferenced files without
deleting them. Cache the result only while the four sealed files remain
unchanged. Check the current and rollback readers under the release lock.
Keep the independent copy through replacement.

Both authenticated previews must agree with the checkpoint. Each transaction
rechecks the two acknowledgements, positions and fence and reclaims up to
eight inactive payloads. It preserves active and conflicting heads, receipts,
ancestry and deletion evidence. After a pass with no remaining work on
either side, the service records completion and skips that point.

## Operate

Use `systemctl status canvas-journal-maintain.timer` and the aggregate
`/var/lib/canvas-cn-journal-health/monitor.json`. Private evidence stays in
`/var/lib/canvas-cn-journal`. An explicit checkpoint refusal ends a pass.
A lost reply leaves `unconfirmed.json` across restarts and newer archives.
Stop the timer, reconcile both peers against the recorded checkpoint and
archive the marker only after resolving the outcome. Never reset a cursor.

The Project alert watches reclamation and journal capacity separately from
delivery. A missing monitor, an ambiguous batch, or 90% usage needs prompt
inspection. Ordinary errors get 30 minutes, waiting for the cloud scan or
working through batches gets three hours. An open incident closes after a
completed pass and ten minutes of both journals below 80%.
