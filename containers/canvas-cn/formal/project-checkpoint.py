#!/usr/bin/env python3
"""Private storage inventory, independent Project restore and paired journal maintenance."""
import datetime
import re
import tarfile
import tempfile
import urllib.parse
import urllib.request
import urllib.error
import argparse
import http.client
import importlib.util
import shutil
import stat
import time
import gzip
import hashlib
import json
import os
import signal
import subprocess
from contextlib import closing, contextmanager
import sys
import select
from pathlib import Path
import sqlite3
from typing import NamedTuple

CAPTURE_WINDOW = 26 * 3600
RELEASE_LOCK = Path('/run/lock/canvas-cn-formal-release.lock')


def outbound_digest(db, sequence, tables):
    head, = db.execute(
        'SELECT event_id FROM project_sync_outbox WHERE sequence=?', (sequence,),
    ).fetchone()
    for table in ('project_sync_erased', 'project_sync_compacted'):
        if table in tables:
            row = db.execute(f'SELECT hash FROM {table} WHERE head=?', (head,)).fetchone()
            if row:
                return row[0]
    digest = hashlib.sha256()
    chunks = db.execute(
        'SELECT payload FROM project_sync_payloads WHERE head=? ORDER BY chunk', (head,),
    )
    count = 0
    for payload, in chunks:
        digest.update(payload.encode('utf-8') if isinstance(payload, str) else gzip.decompress(payload))
        count += 1
    if not count:
        raise ValueError('The restored outbox has no payload or digest at its tip')
    return digest.hexdigest()


def read_checkpoint(path):
    with closing(sqlite3.connect(path.as_uri() + '?mode=ro', uri=True)) as db:
        db.execute('PRAGMA trusted_schema=OFF')
        tables = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        if 'project_sync_peer' not in tables:
            return None
        peer = db.execute(
            'SELECT p.origin,p.epoch,p.sequence,r.hash FROM project_sync_peer p '
            'JOIN project_sync_receipts r ON p.sequence=r.sequence',
        ).fetchone()
        if not peer:
            return None
        if db.execute('PRAGMA quick_check').fetchone() != ('ok',):
            raise ValueError('The restored Project store failed integrity checking')
        origin, epoch, sequence = db.execute(
            'SELECT origin,epoch,sequence FROM project_sync_meta',
        ).fetchone()
        peer_origin, peer_epoch, peer_sequence, peer_hash = peer
        if {origin, peer_origin} != {'cn', 'overseas'}:
            raise ValueError('The restored store does not contain the regional Project stream pair')
        return {
            origin: {
                'epoch': epoch, 'sequence': sequence,
                'hash': outbound_digest(db, sequence, tables) if sequence else None,
            },
            peer_origin: {'epoch': peer_epoch, 'sequence': peer_sequence, 'hash': peer_hash},
        }


spec = importlib.util.spec_from_file_location('maintenance', Path(__file__).with_name('maintenance.py'))
maintenance = importlib.util.module_from_spec(spec)
spec.loader.exec_module(maintenance)


def inventory(data, backups, code, extra, release_state):
    """Never follow links or infer retirement authority from a directory name."""
    seen = set()
    now = time.time()
    items = []

    def allocated(path):
        info = path.lstat()
        key = info.st_dev, info.st_ino
        if key in seen:
            return 0
        seen.add(key)
        size = info.st_blocks * 512
        if stat.S_ISDIR(info.st_mode):
            size += sum(allocated(child) for child in path.iterdir())
        return size

    points = {a.path: a for a in maintenance.archive_inventory(backups)}
    pins, candidates, invalid = set(), [], set()
    for path in points:
        try:
            maintenance.Snapshot.verify_checksum(path)
        except (OSError, ValueError, RuntimeError):
            invalid.add(path)
    if release_state:
        state = json.loads(release_state.read_bytes())
        pending = state.get('archiveCaptures', [])
        if not isinstance(pending, list) or not all(isinstance(key, str) and re.fullmatch('[a-z0-9_]{8}', key)
                                                     for key in pending):
            raise ValueError('invalid-archive-pins')
        pins = set(pending)
        try:
            anchors, expired = maintenance.archive_rotation(backups, list(points.values()), protected=pins)
        except ValueError:
            anchors, expired = [], []
            invalid.update(a.path for a in points.values() if a.captured_at.replace(tzinfo=datetime.UTC).timestamp() > now)
        if anchors and not invalid.intersection(anchors) and not state.get('archivePending'):
            candidates = [path for path in expired if path not in invalid and points[path].kind]
    for base in (data, backups, code, *extra):
        for path in sorted(base.iterdir()):
            purpose, owner, reason = 'unknown', 'unknown', 'ownership-unverified'
            if path.is_symlink():
                reason = 'link'
            elif path in points:
                point = points[path]
                purpose = point.kind or 'unclassified'
                owner, reason = 'backup', 'rotation-only'
                if path in invalid:
                    reason = 'unverified'
                elif path.name[17:] in pins:
                    reason = 'pending-release'
                elif path in candidates:
                    reason = None
            elif base == backups and path.name.startswith('.incomplete.'):
                if (path / 'capture.json').is_file():
                    purpose, owner, reason = 'sealed', 'backup', 'pending-publication'
                elif (path / 'seed').is_file():
                    purpose, owner, reason = 'seed', 'backup', 'capture-lock'
            elif base == data and path.name in ('state', 'artifacts'):
                purpose, owner, reason = path.name, 'runtime', 'live'
            elif base == code:
                purpose, owner, reason = 'code', 'release', 'rollback-or-install'
            else:
                for label in ('preview', 'incident', 'reconciliation', 'restore'):
                    if label in path.name.lower():
                        purpose, reason = label, 'check-owner-use-and-independent-copy'
                        break
            info = path.lstat()
            stamp = points[path].captured_at.replace(tzinfo=datetime.UTC).timestamp() if path in points else info.st_mtime
            items.append(dict(path=str(path), ageSeconds=max(0, int(now - stamp)), purpose=purpose,
                              owner=owner, uid=info.st_uid, protectedBy=reason, eligible=path in candidates,
                              allocatedBytes=allocated(path)))
    cleanup = backups / 'cleanup.json'
    return dict(items=items, lastCleanup=json.loads(cleanup.read_bytes()) if cleanup.exists() else None,
                capture=maintenance.capture_budget(data, backups),
                backupFreeBytes=shutil.disk_usage(backups).free, hostFreeBytes=shutil.disk_usage(data).free)


def verified_reader(reader, source):
    manifest = json.loads((reader / 'release.json').read_bytes())
    if (not (reader / '.verified').is_file() or reader.name != manifest['commit']
            or not re.fullmatch('[a-f0-9]{40}', reader.name)):
        raise ValueError('unverified-reader')
    for name in ('journal-reader.json', 'worker/index.js', 'project-format.json', 'state-version.json'):
        with (reader / name).open('rb') as stream:
            if hashlib.file_digest(stream, 'sha256').hexdigest() != manifest['files'][name]:
                raise ValueError('reader-digest')
    if json.loads((reader / 'journal-reader.json').read_bytes()) != {'read': 1}:
        raise ValueError('journal-reader')
    for name in ('project-format.json', 'state-version.json'):
        if manifest['files'][name] != source['files'][name]:
            raise ValueError('incompatible-store-reader')
    return reader.name


class RecoveryInputs(NamedTuple):
    archive: Path
    receipt: Path
    reader: Path
    rollback: Path


def restore_proof(inputs, job=None):
    archive, receipt, reader, rollback = inputs
    # Provenance comes from the private off-host restore receipt, never from the filename.
    proof = json.loads(receipt.read_bytes())
    if job is not None:
        expected = drill_job(job, archive)
        if (receipt.is_symlink() or receipt.stat().st_mode & 0o077 or reader.name == rollback.name
                or any(proof.get(key) != value for key, value in expected.items())
                or proof['readers'] != [reader.name, rollback.name]):
            raise ValueError('drill-evidence-mismatch')
    if proof['verified'] is not True:
        raise ValueError('missing-independent-proof')
    return inspect_archive(archive, reader, rollback, proof, for_journal=True)


def drill_job(path, archive):
    return validate_job(json.loads(path.read_bytes()), archive.name)


def validate_job(job, archive_name):
    """Trusted control-plane metadata, delivered separately from the restored files."""
    if (job['status'] != 'completed' or job['region'] != 'cn-hangzhou'
            or job['source'] == job['target'] or job['archive'] != archive_name
            or not re.fullmatch('[a-zA-Z0-9_-]+', archive_name)
            or not all(re.fullmatch('[a-f0-9]{64}', job[k]) for k in ('sha256', 'captureSha256'))
            or not all(re.fullmatch(r'i-[a-z0-9]+', job[k]) for k in ('source', 'target'))
            or not all(re.fullmatch(r'[a-zA-Z0-9_-]{1,128}', job[k]) for k in ('point', 'job'))):
        raise ValueError('invalid-restore-job')
    return {k: job[k] for k in ('source', 'target', 'region', 'point', 'job', 'archive',
                               'sha256', 'captureSha256')}


def bind_restore(plan_path, response_path, target):
    """Compare the trusted regional DescribeRestoreJobs2 response with the approved restore."""
    plan = json.loads(plan_path.read_bytes())
    response = json.loads(response_path.read_bytes())
    if response['Success'] is not True or str(response['Code']) != '200':
        raise ValueError('unconfirmed-cloud-restore')
    rows = [r for r in response['RestoreJobs']['RestoreJob'] if r['RestoreId'] == plan['job']]
    expected = dict(SourceType='ECS_FILE', RestoreType='ECS_FILE', Status='COMPLETE',
                    SourceInstanceId=plan['source'], TargetClientId=plan['targetClient'],
                    TargetPath=plan['targetPath'], SnapshotId=plan['point'])
    path = Path(plan['targetPath'])
    if (not plan['targetClient'] or not path.is_absolute() or '..' in path.parts or path == Path('/')
            or len(rows) != 1 or rows[0].get('ErrorMessage')
            or rows[0].get('TargetInstanceId', plan['target']) != plan['target']
            or any(rows[0].get(k) != value for k, value in expected.items())):
        raise ValueError('unconfirmed-cloud-restore')
    job = validate_job(dict(plan, status='completed'), plan['archive'])
    publish_private(target, dict(job, status='completed'))
    return {'bound': True}


def checked_store(path):
    db = sqlite3.connect(path.as_uri() + '?mode=ro', uri=True)
    try:
        db.execute('PRAGMA trusted_schema=OFF')
        if db.execute('PRAGMA integrity_check').fetchall() != [('ok',)]:
            raise ValueError('database-integrity')
        return db
    except BaseException:
        db.close()
        raise


def artifact_references(db):
    if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='_cf_KV'").fetchone():
        return []
    row = db.execute("SELECT value FROM _cf_KV WHERE key='agent-artifact-index'").fetchone()
    if not row:
        return []
    # Workerd stores structured clones as V8 data. Decode as data, never source.
    decoder = """
    const index = require('node:v8').deserialize(require('node:fs').readFileSync(0));
    if (!index || typeof index !== 'object' || Array.isArray(index)) process.exit(1);
    const refs = [];
    for (const item of Object.values(index)) {
      if (typeof item.complete !== 'boolean') process.exit(1);
      if (item.complete && item.resident !== false) refs.push([item.key, item.bytes, item.digest]);
    }
    process.stdout.write(JSON.stringify(refs));
    """
    if not isinstance(row[0], bytes) or len(row[0]) > 2 * 1024**2:
        raise ValueError('artifact-reference')
    result = subprocess.run(['node', '--max-old-space-size=128', '-e', decoder], input=row[0],
                            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=15)
    if result.returncode:
        raise ValueError('artifact-reference')
    return json.loads(result.stdout)


def verify_artifacts(root, references):
    """Match the pinned Miniflare R2 index, including multipart object etags."""
    blobs = root / 'canvas-cn-formal-artifacts-v1/blobs'
    verified = set()
    objects = {}

    def check(blob, size, expected):
        if not re.fullmatch('[0-9a-f]{80}', blob):
            raise ValueError('artifact-integrity')
        path = blobs / blob
        if not path.is_file() or path.stat().st_size != size:
            raise ValueError('artifact-integrity')
        with path.open('rb') as stream:
            if hashlib.file_digest(stream, lambda: hashlib.md5(usedforsecurity=False)).hexdigest() != expected:
                raise ValueError('artifact-integrity')
        verified.add(blob)
        return path

    for path in root.rglob('*.sqlite'):
        with closing(checked_store(path)) as db:
            if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='_mf_objects'").fetchone():
                continue
            for key, blob, size, etag in db.execute('SELECT key,blob_id,size,etag FROM _mf_objects'):
                if key in objects:
                    raise ValueError('artifact-integrity')
                files = []
                if blob is not None:
                    files.append(check(blob, size, etag))
                else:
                    parts = db.execute('SELECT blob_id,size,checksum_md5 FROM _mf_multipart_parts '
                                       'WHERE object_key=? ORDER BY part_number', (key,))
                    digest = hashlib.md5(usedforsecurity=False)
                    total = 0
                    for part, length, checksum in parts:
                        files.append(check(part, length, checksum))
                        digest.update(bytes.fromhex(checksum))
                        total += length
                    if not files or size != total or etag != f'{digest.hexdigest()}-{len(files)}':
                        raise ValueError('artifact-integrity')
                content = hashlib.sha256()
                for file in files:
                    with file.open('rb') as stream:
                        hashlib.file_digest(stream, lambda: content)
                objects[key] = (size, content.hexdigest())
            for row in db.execute('SELECT blob_id,size,checksum_md5 FROM _mf_multipart_parts WHERE object_key IS NULL'):
                check(*row)
    if any(p.is_file() and (p.parent != blobs or p.name not in verified) for p in root.glob('*/blobs/*')):
        raise ValueError('unindexed-artifact')
    for key, size, digest in references:
        if type(size) is not int or objects.get(key) != (size, digest):
            raise ValueError('artifact-reference')
    return len(verified)


def inspect_archive(archive, reader, rollback, proof, *, for_journal, weekly=False):
    if archive.is_symlink() or any((archive / name).is_symlink() or not (archive / name).is_file()
                                   for name in ('state.tar.gz', 'state.sha256', 'release.json', 'capture.json')):
        raise ValueError('invalid-archive-files')
    manifest = (archive / 'release.json').read_bytes()
    marker = maintenance.capture_record(archive, manifest)
    if (not marker or proof['archive'] != archive.name or
            proof['captureSha256'] != hashlib.sha256((archive / 'capture.json').read_bytes()).hexdigest() or
            proof['sha256'] != (archive / 'state.sha256').read_text().split()[0]):
        raise ValueError('missing-independent-proof')
    captured = datetime.datetime.strptime(marker['capturedAt'], '%Y%m%dT%H%M%SZ').replace(tzinfo=datetime.UTC)
    age = time.time() - captured.timestamp()
    if age < 0 or (for_journal and age > CAPTURE_WINDOW) or (weekly and age >= 7 * 86400):
        raise ValueError('stale-capture')
    source = json.loads(manifest)
    readers = [verified_reader(path, source) for path in (reader, rollback)]
    identity = maintenance.seed_identity((archive / 'state.tar.gz').stat())
    maintenance.verify_operation_restore(archive, reader)
    if maintenance.operation_format(rollback)[0] < maintenance.operation_format(reader)[0]:
        raise ValueError('incompatible-rollback-reader')
    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory)
        seen = set()
        with tarfile.open(archive / 'state.tar.gz', 'r:gz') as bundle:
            for item in bundle:
                name = Path(item.name)
                if (not (item.isfile() or item.isdir()) or not name.parts or name.is_absolute()
                        or '..' in name.parts or name in seen):
                    raise ValueError('unsupported-restore-member')
                seen.add(name)
                if item.size + maintenance.DISK_RESERVE > shutil.disk_usage(root).free:
                    raise ValueError('restore-headroom')
                bundle.extract(item, root, filter='data')
        if identity != maintenance.seed_identity((archive / 'state.tar.gz').stat()):
            raise ValueError('archive-changed')
        if not (root / 'artifacts').is_dir():
            raise ValueError('missing-artifacts')
        databases = list((root / 'state').rglob('*.sqlite'))
        references = []
        if not for_journal:
            for path in databases:
                with closing(checked_store(path)) as db:
                    references.extend(artifact_references(db))
        checkpoint = single_checkpoint(databases)
        if not for_journal:
            return dict(proof, databases=len(databases), readers=readers, capturedAt=marker['capturedAt'],
                        artifacts=verify_artifacts(root / 'artifacts', references),
                        positions={name: tip['sequence'] for name, tip in checkpoint.items()})
    return dict(checkpoint=checkpoint, recovery=dict(archiveSha256=proof['sha256'],
                capturedAt=int(captured.timestamp() * 1000), restoredAt=int(time.time() * 1000),
                restoreReader=readers[0], rollbackReader=readers[1], journalReader=1))


def single_checkpoint(paths):
    checkpoints = [value for path in paths if (value := read_checkpoint(path)) is not None]
    if len(checkpoints) != 1:
        raise ValueError('expected-one-project-store')
    return checkpoints[0]


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


class CheckpointRefused(ValueError):
    pass


def request(peer, body=None):
    url = urllib.parse.urlsplit(peer['url'])
    if (url.scheme != 'https' and not (url.scheme == 'http' and url.hostname in ('127.0.0.1', '::1'))
            or url.username or url.password or url.path or url.query or url.fragment):
        raise ValueError('invalid-peer')
    route, token = ('status', peer['status']) if body is None else ('compact', peer['admin'])
    req = urllib.request.Request(peer['url'] + '/api/project-sync/' + route,
                                 data=None if body is None else json.dumps(body).encode(),
                                 headers={'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json'})
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    try:
        with opener.open(req, timeout=15) as response:
            return json.loads(response.read(8192))
    except urllib.error.HTTPError as error:
        if error.code == 409 and json.loads(error.read(8192)) == {'error': 'unverified-checkpoint'}:
            raise CheckpointRefused('unverified-checkpoint') from None
        raise


def journal_usage(name, state, previous, now):
    used, limit = state['journalBytes'], state['journalLimitBytes']
    if (state['origin'] != name or type(used) is not int or type(limit) is not int
            or used < 0 or limit <= 0 or type(state['fenced']) is not bool):
        raise ValueError('invalid-journal-status')
    prior = previous.get(name, {})
    elapsed = now - previous.get('at', now)
    growth = used - prior['journalBytes'] if prior.get('epoch') == state['epoch'] and 0 < elapsed <= 172800 else None
    return dict(epoch=state['epoch'], fenced=state['fenced'], journalBytes=used, remainingBytes=limit - used,
                growthBytes=growth, growthSeconds=elapsed if growth is not None else None,
                oldestPendingAt=state['oldestPendingAt'])


def private_peers(credentials):
    if credentials.is_symlink() or not credentials.is_file() or credentials.stat().st_mode & 0o077:
        raise ValueError('private-credentials-required')
    return json.loads(credentials.read_bytes())


def guard_release(lock, current):
    # Invoked by a forced command on the domestic host. No journal credentials.
    import fcntl
    with lock.open('rb') as held:
        fcntl.flock(held, fcntl.LOCK_EX | fcntl.LOCK_NB)
        while select.select([sys.stdin], [], [], 100)[0]:
            line = sys.stdin.readline(10)
            if line == 'done\n':
                return
            if line != 'check\n':
                # On a transport loss, cover the last authorized request timeout.
                time.sleep(20)
                return
            print(current.resolve(strict=True).name, flush=True)


@contextmanager
def release_guard(lock, reader):
    if lock == RELEASE_LOCK:
        # The dedicated identity can only run guard on the pinned domestic host.
        command = ['ssh', '-T', '-F', '/etc/canvas-drill/guard.conf',
                   '-oBatchMode=yes', '-oStrictHostKeyChecking=yes', '-oClearAllForwardings=yes',
                   '-oConnectTimeout=8', '-oControlMaster=no', '-oControlPath=none',
                   '-i', str(Path(os.environ['CREDENTIALS_DIRECTORY']) / 'guard'),
                   'canvas-journal-guard', 'guard']
    else:
        # Isolated loopback tests use the same protocol and a real competing lock.
        command = [sys.executable, '-IB', __file__, 'guard', '--lock', lock]
    with subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL) as child:
        def confirm():
            child.stdin.write(b'check\n')
            child.stdin.flush()
            if (not select.select([child.stdout], [], [], 10)[0] or
                    os.read(child.stdout.fileno(), 64) != (reader.name + '\n').encode()):
                raise ValueError('release-guard-unavailable')
        try:
            confirm()
            yield confirm
        finally:
            try:
                child.communicate(b'done\n', timeout=3)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait()


def assess(proof, peers, previous, apply, *, preflight=False, ledger=None, confirm=None):
    if ledger is not None and (not apply or confirm is None):
        raise ValueError('journal-interlock')
    positions = proof['checkpoint']
    report = dict(at=time.time(), recovery=proof['recovery'])
    streams = (('cn', 'overseas'), ('overseas', 'cn'))

    def status(name, other):
        state = request(peers[name])
        tip, inbound = positions[name], positions[other]
        received = state['received']
        counters = (state['compactedThrough'], state['acknowledged'], state['sequence'],
                    state['journalBytes'], state['journalLimitBytes'], received['sequence'])
        if (state['origin'] != name or state['epoch'] != tip['epoch'] or state['fenced'] is not False
                or type(state['journalReader']) is not int or state['journalReader'] != 1
                or any(type(n) is not int or n < 0 for n in counters)
                or received['origin'] != other or received['epoch'] != inbound['epoch']
                or received['sequence'] < inbound['sequence']
                or not re.fullmatch('[a-f0-9]{64}', received['hash'])
                or (received['sequence'] == inbound['sequence'] and received['hash'] != inbound['hash']) or
                not 0 <= state['compactedThrough'] <= tip['sequence'] <= state['acknowledged'] <= state['sequence']):
            raise ValueError('inconsistent-peer')
        return state

    def paired_status():
        # A save between samples can put the receiver ahead of our first read.
        for _ in range(2):
            pair = {name: status(name, other) for name, other in streams}
            if all(pair[name]['acknowledged'] <= pair[other]['received']['sequence'] <= pair[name]['sequence']
                   for name, other in streams):
                return pair
        raise ValueError('inconsistent-acknowledgements')

    def batch(name, other, dry):
        value = request(peers[name], dict(proof, dryRun=dry))
        if (type(value['outboundThrough']) is not int or type(value['inboundThrough']) is not int or
                value['outboundThrough'] != positions[name]['sequence'] or
                value['inboundThrough'] != positions[other]['sequence'] or
                any(type(value[key]) is not int or value[key] < 0 for key in ('events', 'bytes')) or
                (not dry and value['events'] > 8)):
            raise ValueError('unproven-range')
        return {key: value[key] for key in ('outboundThrough', 'inboundThrough', 'events', 'bytes')}

    pair = paired_status()
    if preflight:
        return dict(positions={key: tip['sequence'] for key, tip in positions.items()},
                    observedAt=report['at'])
    for name, other in streams:
        state = pair[name]
        report[name] = journal_usage(name, state, previous, report['at'])
        report[name]['preview'] = batch(name, other, True)
    if ledger is not None:
        return retire_batches(report, streams, paired_status, batch, ledger, confirm)
    if apply:
        for name, other in streams:
            paired_status()
            report[name]['applied'] = batch(name, other, False)
    return report


def retire_batches(report, streams, paired_status, batch, ledger, confirm):
    # One certified archive per pass. The server enforces its own transaction
    # limit of eight immutable events, even if the preview covers thousands.
    expiry = report['recovery']['capturedAt'] / 1000 + CAPTURE_WINDOW
    deadline = time.monotonic() + 600
    outstanding = {name: report[name]['preview']['events'] for name, _ in streams}
    removed = {name: 0 for name, _ in streams}
    freed = dict(removed)
    marker = ledger / 'unconfirmed.json'
    for _ in range(256):
        for name, other in streams:
            if not outstanding[name]:
                continue
            if time.monotonic() >= deadline:
                return dict(status='more', events=removed, bytes=freed)
            # Require acknowledgement of the certified prefix, not of a newer
            # tail that may itself be waiting for journal headroom.
            paired_status()
            confirm()
            if time.time() + 15 >= expiry:
                raise ValueError('stale-capture')
            # A crash or lost reply is ambiguous, including across a new point.
            publish_private(marker, dict(region=name, recovery=report['recovery'],
                                         sentAt=time.time_ns()))
            try:
                result = batch(name, other, False)
            except CheckpointRefused:
                # The journal rejected this exact checkpoint before mutation.
                marker.unlink()
                maintenance.Snapshot.sync_directory(ledger)
                raise
            if bool(result['events']) != bool(result['bytes']):
                raise ValueError('unexpected-retirement-progress')
            removed[name] += result['events']
            freed[name] += result['bytes']
            # A concurrent save or erasure may change eligibility. Only the
            # checkpoint range is fixed. A final paired preview decides completion.
            outstanding[name] = max(0, outstanding[name] - result['events']) if result['events'] else 0
            marker.unlink()
            maintenance.Snapshot.sync_directory(ledger)
        if not any(outstanding.values()):
            break
        time.sleep(0.25)
    paired_status()
    remaining = {name: batch(name, other, True)['events'] for name, other in streams}
    return dict(status='more' if any(remaining.values()) else 'complete',
                events=removed, bytes=freed, remaining=remaining)


def publish_private(path, result):
    """Commit a new per-job record without replacing any existing evidence."""
    if path.parent.stat().st_mode & 0o077:
        raise ValueError('private-report-directory-required')
    raw = json.dumps(result, sort_keys=True, allow_nan=False).encode()
    with tempfile.TemporaryDirectory(dir=path.parent) as stage:
        payload = Path(stage) / 'report'
        with payload.open('xb') as output:
            os.fchmod(output.fileno(), 0o600)
            output.write(raw)
            output.flush()
            os.fsync(output.fileno())
        try:
            os.link(payload, path)
        except FileExistsError:
            if (path.is_symlink() or not path.is_file() or path.stat().st_mode & 0o077
                    or path.read_bytes() != raw):
                raise ValueError('conflicting-restore-evidence')
        maintenance.Snapshot.sync_directory(path.parent)


def check_point(args):
    started = time.monotonic()
    proof = drill_job(args.job, args.archive)
    if (args.reader.resolve() == args.rollback.resolve()):
        raise ValueError('incompatible-rollback-reader')
    if args.command == 'drill' and args.identity.read_text().strip() != proof['target']:
        raise ValueError('unexpected-restore-target')
    result = inspect_archive(args.archive, args.reader, args.rollback, proof,
                             for_journal=False, weekly=args.weekly)
    if args.command == 'certify':
        # Only the controller owns the trusted job manifest and receipt directory.
        if json.loads(args.report.read_bytes()) != result:
            raise ValueError('drill-evidence-mismatch')
        publish_private(args.receipt, dict(result, verified=True))
    else:
        publish_private(args.output, result)
    return dict(databases=result['databases'], artifacts=result['artifacts'],
                elapsedSeconds=round(time.monotonic() - started, 3))


def interrupt_drill(signum, frame):
    # Let the scratch directory unwind on systemd timeout. Never interrupt
    # journal maintenance with this handler.
    raise SystemExit(128 + signum)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='command', required=True)
    bind = commands.add_parser('bind', help='bind a completed cloud restore to a trusted plan')
    for name in ('plan', 'response', 'output'):
        bind.add_argument(name, type=Path)
    scan = commands.add_parser('inventory')
    for name in ('data', 'backups', 'code'):
        scan.add_argument(name, type=Path)
    scan.add_argument('--release-state', type=Path)
    scan.add_argument('extra', type=Path, nargs='*')
    status = commands.add_parser('status')
    status.add_argument('credentials', type=Path)
    status.add_argument('--previous', type=Path)
    drill = commands.add_parser('drill', help='check a restored cloud point offline, without credentials')
    certify = commands.add_parser('certify', help='recheck a drill against the independent copy')
    for command in (drill, certify):
        command.add_argument('--weekly', action='store_true', help='require a capture under seven days old')
        for name in ('archive', 'job', 'reader', 'rollback'):
            command.add_argument(name, type=Path)
    drill.add_argument('--identity', type=Path, default=Path('/var/lib/cloud/data/instance-id'))
    drill.add_argument('--output', type=Path, required=True)
    certify.add_argument('report', type=Path)
    certify.add_argument('receipt', type=Path)
    check = commands.add_parser('assess')
    preflight = commands.add_parser('preflight', help='verify receipt and both peers with GET only')
    preflight.add_argument('--job', type=Path, required=True)
    maintain = commands.add_parser('maintain', help='bounded automatic reclamation from a certified restore')
    maintain.add_argument('--job', type=Path, required=True)
    maintain.add_argument('--state', type=Path, required=True)
    maintain.add_argument('--lock', type=Path, default=RELEASE_LOCK)
    for command in (check, preflight, maintain):
        for name in ('archive', 'receipt', 'reader', 'rollback', 'credentials'):
            command.add_argument(name, type=Path)
    check.add_argument('--previous', type=Path)
    check.add_argument('--apply', action='store_true')
    check.add_argument('--lock', type=Path, default=RELEASE_LOCK)
    guard = commands.add_parser('guard', help='hold the domestic release lock for one controller')
    guard.add_argument('--lock', type=Path, default=RELEASE_LOCK)
    args = parser.parse_args()
    if args.command == 'guard':
        current = Path('/opt/analog-canvas/current-formal') if args.lock == RELEASE_LOCK else args.lock.parent / 'current-formal'
        guard_release(args.lock, current)
        return
    if args.command == 'bind':
        result = bind_restore(args.plan, args.response, args.output)
    elif args.command in ('drill', 'certify'):
        signal.signal(signal.SIGTERM, interrupt_drill)
        result = check_point(args)
    elif args.command == 'inventory':
        result = inventory(args.data, args.backups, args.code, args.extra, args.release_state)
    else:
        import fcntl
        peers = private_peers(args.credentials)
        if args.command == 'preflight':
            inputs = RecoveryInputs(args.archive, args.receipt, args.reader, args.rollback)
            print(json.dumps(assess(restore_proof(inputs, args.job), peers, {}, False, preflight=True)))
            return
        previous = json.loads(args.previous.read_bytes()) if getattr(args, 'previous', None) else {}
        if args.command == 'status':
            result = dict(at=time.time())
            for name in ('cn', 'overseas'):
                result[name] = journal_usage(name, request(peers[name]), previous, result['at'])
            print(json.dumps(result))
            return
        automatic = args.command == 'maintain'
        if automatic and (args.state.is_symlink() or not args.state.is_dir() or args.state.stat().st_mode & 0o077):
            raise ValueError('journal-interlock')
        writing = automatic or args.apply
        if writing and args.lock != RELEASE_LOCK:
            if not all(urllib.parse.urlsplit(p['url']).hostname in ('127.0.0.1', '::1')
                       for p in peers.values()):
                parser.error('custom locks require isolated loopback peers')
        # Serialize controller evidence separately from the remote release lock.
        with ((args.state / '.lock').open('ab') if automatic else
              args.lock.open('rb') if writing else open('/dev/null', 'rb')) as lock:
            if writing:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            inputs = RecoveryInputs(args.archive, args.receipt, args.reader, args.rollback)
            if automatic:
                if os.path.lexists(args.state / 'unconfirmed.json'):
                    raise ValueError('journal-interlock')
                job = drill_job(args.job, args.archive)
                key = hashlib.sha256(json.dumps(job, sort_keys=True).encode()).hexdigest()
                completed = args.state / (key + '.done')
                if completed.is_file():
                    if not 0 <= time.time() - json.loads(completed.read_bytes())['capturedAt'] < 7 * 86400:
                        raise ValueError('stale-capture')
                    result = dict(status='already-completed')
                else:
                    proof = restore_proof(inputs, args.job)
                    with release_guard(args.lock, inputs.reader) as confirm:
                        result = assess(proof, peers, {}, True, ledger=args.state, confirm=confirm)
                    result['capturedAt'] = proof['recovery']['capturedAt'] / 1000
                    if result['status'] == 'complete':
                        publish_private(completed, result)
            else:
                result = assess(restore_proof(inputs), peers, previous, args.apply)
    print(json.dumps(result))


if __name__ == '__main__':
    try:
        main()
    except (ValueError, KeyError, IndexError, AttributeError, TypeError, EOFError,
            OSError, RuntimeError, subprocess.TimeoutExpired, sqlite3.Error, tarfile.TarError,
            http.client.HTTPException) as error:
        safe = {'release-guard-unavailable', 'unverified-checkpoint', 'journal-interlock', 'unexpected-retirement-progress', 'stale-capture', 'unsupported-restore-member', 'restore-headroom', 'unconfirmed-cloud-restore',
                'artifact-integrity', 'unindexed-artifact', 'artifact-reference',
                'invalid-archive-files', 'database-integrity', 'invalid-restore-job',
                'unexpected-restore-target', 'missing-independent-proof', 'drill-evidence-mismatch',
                'conflicting-restore-evidence', 'inconsistent-peer', 'inconsistent-acknowledgements',
                'backup-checksum-mismatch', 'incompatible-store-reader', 'incompatible-rollback-reader'}
        reason = str(error) if str(error) in safe else type(error).__name__
        raise SystemExit('Recovery assessment refused: ' + reason) from None
