# Independent regional recovery

Keep production state off operator computers. Use the management session for
commands and redacted results. Never open public SSH for a drill. Nothing in
this directory is auto-installed by a website release.

## Roles and evidence

1. A trusted cloud administrator or scheduler selects the **completed** file
   backup of a sealed regional archive. Pin the cloud backup point, restore
   job, region, production instance, separate target, archive directory name,
   archive digest and capture marker digest independently of the restored
   files. Match the cloud job to the approved source and destination and
   ensure its four files refer to one point. Fail closed if the provider
   cannot attest completion. Only that controller provisions or releases
   cloud resources. Enforce one active job, a cost cap and an independent
   expiry for the target and its disk, including interrupted jobs.
2. Restore only `release.json`, `capture.json`, `state.sha256` and `state.tar.gz`
   into an empty private directory on a separate Hangzhou instance. Deny
   public ingress, business egress, production credentials and peer access.
   Never start a restored application. Use read-only inputs, an unprivileged
   account and disposable disk-backed scratch large enough for extraction
   plus the reserve. The target runs `drill` offline. Its report alone has
   no retirement authority.
3. A separate trusted controller checks the immutable cloud copy again
   with `certify`. Give it the same read-only point, verified reader
   directories and trusted job metadata. Transport only the private report
   from the isolated instance via an authenticated management channel.
   Never accept target-provided readers or job metadata. Require an independent
   cloud copy even when the production machine has a matching archive.
4. Run `preflight` on demand before journal maintenance. This checks the
   receipt, independent archive, 26-hour capture age, compatible readers
   and both peers using status GETs. Give it status tokens only. A stale
   point can support a historical drill but cannot pass preflight. Stop
   on a fence, inconsistent positions or inconclusive response. The optional
   maintenance timer runs only on a separately authorized controller. See
   [bounded journal maintenance](#bounded-journal-maintenance).
5. Retain the independent point and evidence until a verified replacement
   covers both journal floors. Remove disposable instances and scratch,
   verify release, and report the job outcome and any cleanup failure.
   Never retry an uncertain write. Route a failed unit or missing weekly
   success to the operator once per job until resolved.

## Inputs and invocation

Use `python3 -I project-checkpoint.py` with the adjacent `maintenance.py`
from one reviewed revision. Run on Linux with a private temporary directory
and Node.js on the service PATH for decoding workerd structured clones.
The controller supplies a protected `point.json` outside the restore tree.
Example field names and types follow. Replace both digest placeholders
with lowercase SHA-256 values.

```json
{
  "region": "cn-hangzhou",
  "source": "i-source",
  "target": "i-isolated",
  "point": "point-1",
  "job": "restore-1",
  "status": "completed",
  "archive": "20261212T181725Z-example1",
  "sha256": "<digest of state.tar.gz>",
  "captureSha256": "<digest of capture.json>"
}
```

For Alibaba Cloud use `python3 -I project-checkpoint.py bind PLAN RESPONSE JOB`
on the controller. Supply the controller's plan with the fields above except
`status`, plus the approved `targetPath` and `targetClient`. Verify the cloud
backup client belongs to the intended target separately. Fetch the raw
[DescribeRestoreJobs2](https://help.aliyun.com/zh/cloud-backup/developer-reference/api-hbr-2017-09-08-describerestorejobs2)
JSON for the selected Hangzhou job from the authenticated cloud account.
The response is a trusted input, not a signed proof. Binding accepts one
complete matching file restore and rejects partial completion. Use a
dedicated empty restore path. A controller must authenticate these inputs,
never let the restore target supply them.

Use immutable per-job paths on a private filesystem. Output parents must
be mode 0700. Record names must never point into an archive or reader.
Publish via a hard link on the same filesystem. A replay of identical
evidence is safe. A conflicting result fails without replacing the old one.

```sh
python3 -I project-checkpoint.py drill ARCHIVE JOB READER ROLLBACK --weekly --output REPORT
python3 -I project-checkpoint.py certify ARCHIVE JOB READER ROLLBACK REPORT RECEIPT --weekly
python3 -I project-checkpoint.py preflight ARCHIVE RECEIPT READER ROLLBACK OBSERVERS --job JOB
```

The first command compares the target with the cloud-init instance ID.
Override the identity file only in isolated tests. `--weekly` excludes
captures aged seven days or older. Both offline checks validate the archive
digest, integrity-check all SQLite stores and require a unique Project
checkpoint. Check stored R2 references against blob lengths and checksums,
including multipart data. Require matching byte lengths and SHA-256 for
completed resident Agent attachments. The controller also compares the target
report. Supply `OBSERVERS` as a mode 0600 JSON object with `cn` and `overseas`
entries, each with `url` and `status` only.

## Optional systemd units

Install the two Python files under `/opt/canvas-drill/` and use a dedicated
`canvas-drill` account. On the isolated target install only the drill
service and timer. On the controller install the certify service and
timer plus the on-demand preflight service. Maintenance is a separate opt-in. Provision trusted
`/etc/canvas-drill/point.json` and a root-controlled `point.env` containing
absolute `ARCHIVE`, `READER`, `ROLLBACK` paths and a unique alphanumeric
`RUN` per point, digest and reader pair. Mount the independent copy read-only.
The report and receipt each use `/var/lib/canvas-drill/<RUN>.json` on their
respective hosts. Deliver the report to `/var/lib/canvas-reports/<RUN>.json`
on the controller. Keep observers in `/etc/canvas-drill/observers.json`.

Use prepared hosts only. The [drill](canvas-cloud-drill.timer) and
[certification](canvas-cloud-certify.timer) schedules verify staged inputs.
The operator or external cloud scheduler must
stage the new point and transfer evidence before each run. They do not
create instances, request cloud restores, send mail or release disks.
For short-lived hosts start each service after its prerequisite succeeds
instead of enabling timers. Recheck failed jobs before rerunning. Keep both
timers disabled until the cloud handoff, alerts, budget and expiry are tested.

## Bounded journal maintenance

Keep the controller separate from both production and the offline restore
target. Use the same reviewed release tools on both recovery hosts. Bind and
certify one point per run. Keep job metadata, the archive, report and approved
reader directories immutable during each pass. A weekly drill older than
26 hours cannot authorize reclamation.

On the trusted controller only, supply a private, root-managed
`/etc/canvas-drill/maintenance-peers.json` in the
[peer format](../README.md#operating-rules). The domestic endpoint must stay
private. Keep the state directory private and durable across jobs. Do not
provision administrative peer tokens to either drill or certification tasks.

The controller requires a pinned, private SSH connection to the domestic
release host. Configure the `canvas-journal-guard` alias in root-managed
`/etc/canvas-drill/guard.conf` with `HostName`, dedicated `User`,
`IdentitiesOnly yes`, and `UserKnownHostsFile` for that host. Supply the
dedicated identity at `/etc/canvas-drill/guard.key` through systemd credentials.
Restrict this identity on the domestic host to the forced command
`/usr/bin/python3 -IB /opt/canvas-drill/project-checkpoint.py guard` with
no forwarding, shell or PTY. Its unprivileged user needs read access to the
existing release lock and traversal of the current release link. Leave the
public firewall unchanged. The guard takes the actual domestic lock, reports
the serving release before previews and each batch, and releases the lock
when the controller finishes. A busy lock, lost channel or different reader
stops the pass. Custom lock paths are restricted to isolated loopback tests.

After a successful read-only preflight and operator authorization, enable
`canvas-journal-maintain.timer` with the service of the same name and the
root-owned `/etc/canvas-drill/enable-maintenance` switch. Removing the switch
prevents the next pass. The controller checks every 15 minutes and skips a
completed point. Each pass revalidates the certified archive and both readers,
previews both ranges and rechecks both peers before each write. It yields on
an unconfirmed checkpoint, after 256 rounds or after ten minutes of batching.
A newer pending write beyond a fully acknowledged prefix cannot block the
prefix. The count in a preview may change when a user saves or erases data.
Each round sends at most one eight-event transaction per peer.
A continuation rechecks all evidence. A final paired preview must show zero
remaining eligible events before the controller records completion.

A missing or invalid response leaves `unconfirmed.json` in
`/var/lib/canvas-journal-maintain`. Stop the timer, compare the stored region
and recovery proof with both current floors, receipts and fresh previews.
Keep the evidence. Only after an operator resolves the outcome may the marker
be archived and the timer re-enabled. Never edit the peer cursors.
An explicit checkpoint refusal stops the pass without marking an ambiguous
write. A completed point older than a week fails the next scheduled check.
Monitor controller service failures independently. A capacity alert remains
open until live samples on both sides prove relief.
