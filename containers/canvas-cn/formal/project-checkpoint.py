#!/usr/bin/env python3
"""Verify a daily Project archive and reclaim acknowledged journal payloads."""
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


def sibling(name):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(name + '.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


maintenance = sibling('maintenance')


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


def restore_proof(inputs):
    # Preserve the existing operator command for a true off-host restore.
    archive, receipt, reader, rollback = inputs
    proof = json.loads(receipt.read_bytes())
    if (proof.get('verified') is not True or any(proof.get(k) != v for k, v in archive_id(archive).items())):
        raise ValueError('missing-independent-proof')
    return inspect_archive(archive, reader, rollback)


def archive_id(archive):
    return dict(archive=archive.name, sha256=(archive / 'state.sha256').read_text().split()[0],
                captureSha256=hashlib.sha256((archive / 'capture.json').read_bytes()).hexdigest())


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

    indexes = 0
    for path in root.rglob('*.sqlite'):
        with closing(checked_store(path)) as db:
            if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='_mf_objects'").fetchone():
                continue
            indexes += 1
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
    # The bucket may retain old files after an object is replaced. They are
    # kept in the archive. A missing or corrupt referenced object still fails.
    spare = 0
    for path in root.glob('*/blobs/*'):
        if not path.is_file() or path.parent != blobs or not re.fullmatch('[0-9a-f]{80}', path.name):
            raise ValueError('unindexed-artifact')
        if path.name not in verified:
            spare += 1
    for key, size, digest in references:
        if type(size) is not int or objects.get(key) != (size, digest):
            raise ValueError('artifact-reference')
    if spare and not indexes:
        raise ValueError('unindexed-artifact')
    return len(verified), spare


def inspect_archive(archive, reader, rollback):
    if archive.is_symlink() or any((archive / name).is_symlink() or not (archive / name).is_file()
                                   for name in ('state.tar.gz', 'state.sha256', 'release.json', 'capture.json')):
        raise ValueError('invalid-archive-files')
    manifest = (archive / 'release.json').read_bytes()
    marker = maintenance.capture_record(archive, manifest)
    if not marker:
        raise ValueError('invalid-archive-files')
    proof = archive_id(archive)
    captured = datetime.datetime.strptime(marker['capturedAt'], '%Y%m%dT%H%M%SZ').replace(tzinfo=datetime.UTC)
    age = time.time() - captured.timestamp()
    if not 0 <= age <= CAPTURE_WINDOW:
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
        for path in databases:
            with closing(checked_store(path)) as db:
                references.extend(artifact_references(db))
        checkpoint = single_checkpoint(databases)
        count, spare = verify_artifacts(root / 'artifacts', references)
    return dict(databases=len(databases), artifacts=count, unreferenced=spare, checkpoint=checkpoint,
                recovery=dict(archiveSha256=proof['sha256'],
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
                                 headers={'Authorization': 'Bearer ' + token, 'User-Agent': 'Analog-Canvas-Journal/1.0',
                                          'Content-Type': 'application/json'})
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


def service_peers():
    config = Path('/etc/analog-canvas-formal')
    source = Path(os.environ['CREDENTIALS_DIRECTORY']) / 'overseas-admin'
    overseas = 'https://analog-canvas-origin.tokenzhang.com'
    if (config / 'peer-origin').read_text().strip() != overseas:
        raise ValueError('invalid-peer')
    def secret(path):
        value = path.read_text().strip()
        if not value or '\n' in value or '\r' in value:
            raise ValueError('invalid-peer')
        return value
    return dict(cn=dict(url='http://127.0.0.1:8792', status=secret(config / 'sync-inbound-token'),
                        admin=secret(config / 'sync-admin-token')),
                overseas=dict(url=overseas, status=secret(config / 'sync-outbound-token'),
                              admin=secret(source)))

def private_peers(credentials):
    if credentials.is_symlink() or not credentials.is_file() or credentials.stat().st_mode & 0o077:
        raise ValueError('private-credentials-required')
    return json.loads(credentials.read_bytes())


def assess(proof, peers, previous, apply, *, ledger=None, confirm=None):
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
        value = request(peers[name], dict(checkpoint=positions, recovery=proof['recovery'], dryRun=dry))
        if (type(value['outboundThrough']) is not int or type(value['inboundThrough']) is not int or
                value['outboundThrough'] != positions[name]['sequence'] or
                value['inboundThrough'] != positions[other]['sequence'] or
                any(type(value[key]) is not int or value[key] < 0 for key in ('events', 'bytes')) or
                (not dry and value['events'] > 8)):
            raise ValueError('unproven-range')
        return {key: value[key] for key in ('outboundThrough', 'inboundThrough', 'events', 'bytes')}

    pair = paired_status()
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
    deadline = time.monotonic() + 75
    outstanding = {name: report[name]['preview']['events'] for name, _ in streams}
    removed = {name: 0 for name, _ in streams}
    freed = dict(removed)
    marker = ledger / 'unconfirmed.json'
    for _ in range(128):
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
        time.sleep(0.15)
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


def stamp(archive):
    # Never reuse a local result after a replacement, write or metadata change.
    names = ('state.tar.gz', 'state.sha256', 'release.json', 'capture.json')
    def identify(path):
        st = path.lstat()
        if not stat.S_ISREG(st.st_mode):
            raise ValueError('invalid-archive-files')
        return [st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns, st.st_ctime_ns]
    return {key: identify(archive / key) for key in names}


def local_check(archive, reader, rollback, state=None):
    if (reader.resolve() == rollback.resolve() or archive.is_symlink() or
            maintenance.capture_record(archive, (archive / 'release.json').read_bytes())['kind'] != 'daily'):
        raise ValueError('invalid-archive-files')
    seal = stamp(archive)
    proof = inspect_archive(archive, reader, rollback)
    if seal != stamp(archive):
        raise ValueError('archive-changed')
    if state:
        summary = dict(proof, stamp=seal, archive=archive.name,
                       operationReader=maintenance.operation_format(reader)[0])
        save_record(state / 'local-check.json', summary)
    return dict(databases=proof['databases'], artifacts=proof['artifacts'], unreferenced=proof['unreferenced'],
                positions={k: v['sequence'] for k, v in proof['checkpoint'].items()})


def interrupt_drill(signum, frame):
    # Clean temporary files on timeout. A batch already sent keeps its durable interlock.
    raise SystemExit(128 + signum)


@contextmanager
def exclusive(lock, peers):
    import fcntl
    if lock != RELEASE_LOCK and not all(urllib.parse.urlsplit(p['url']).hostname in ('127.0.0.1', '::1')
                                        for p in peers.values()):
        raise ValueError('journal-interlock')
    with lock.open('rb') as held:
        fcntl.flock(held, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield


def save_record(path, body):
    with tempfile.TemporaryDirectory(dir=path.parent) as tmp:
        item = Path(tmp) / 'receipt'
        publish_private(item, body)
        os.replace(item, path)
        maintenance.Snapshot.sync_directory(path.parent)


def already_completed(ledger, seal):
    complete = ledger / 'complete.json'
    return complete.exists() and json.loads(complete.read_bytes())['stamp'] == seal


def maintain(args, peers):
    """Use only the newest locally inspected point covered by the same cloud job."""
    cloud = sibling('cloud_coverage')
    archive, ledger = args.archive, args.state
    if (ledger.is_symlink() or ledger.stat().st_mode & 0o077 or
            ledger.stat().st_uid != os.geteuid() or archive.resolve() != archive):
        raise ValueError('journal-interlock')
    real = args.lock == RELEASE_LOCK
    if real:
        if (args.logs != cloud.LOGS or archive.parent != Path('/var/backups/analog-canvas-formal')
                or ledger != Path('/var/lib/canvas-cn-journal')
                or peers['cn']['url'] != 'http://127.0.0.1:8792'
                or peers['overseas']['url'] != 'https://analog-canvas-origin.tokenzhang.com'):
            raise ValueError('journal-interlock')
        if (archive.stat().st_dev != Path('/').stat().st_dev or archive.is_mount() or
                any(p.is_mount() for p in archive.parents if p != Path('/')) or
                any((archive / name).is_mount() for name in stamp(archive))):
            raise ValueError('unverified-checkpoint')
        current = Path('/opt/analog-canvas/current-formal')
        instance_path = Path('/var/lib/cloud/data/instance-id')
    else:
        current = args.lock.parent / 'current-formal'
        instance_path = args.lock.parent / 'instance-id'
    if os.path.lexists(ledger / 'unconfirmed.json'):
        raise ValueError('journal-interlock')
    complete = ledger / 'complete.json'
    seal = stamp(archive)
    if already_completed(ledger, seal):
        return dict(status='already-completed')
    cached = ledger / 'local-check.json'
    previous = json.loads(cached.read_bytes()) if cached.exists() else {}
    point = cloud.coverage(args.logs, instance_path.read_text().strip(), archive, seal) if args.apply else None
    if previous.get('stamp') != seal or previous.get('archive') != archive.name:
        local_check(archive, args.reader, args.rollback, ledger)
    proof = json.loads(cached.read_bytes())
    if proof['stamp'] != seal:
        raise ValueError('archive-changed')
    # Reuse the inspection only at a proven operation capability. Recheck
    # the archived writer and pending formats before accepting any downgrade.
    capability = maintenance.operation_format(args.reader)[0]
    if proof.get('operationReader') != capability:
        maintenance.verify_operation_restore(archive, args.reader)
        proof['operationReader'] = capability
        save_record(cached, proof)
    with exclusive(args.lock, peers):
        def confirm():
            if (stamp(archive) != proof['stamp'] or current.resolve(strict=True) != args.reader.resolve(strict=True)
                    or not 0 <= time.time() - proof['recovery']['capturedAt']/1000 < CAPTURE_WINDOW):
                raise ValueError('archive-changed')
        confirm()
        if os.path.lexists(ledger / 'unconfirmed.json'):
            raise ValueError('journal-interlock')
        if real:
            release = json.loads(Path('/var/lib/canvas-cn-release/monitor.json').read_bytes())
            if (release['serving'] != args.reader.name or
                    Path(release['previous']).resolve() != args.rollback.resolve()):
                raise ValueError('reader-changed')
        source = json.loads((archive / 'release.json').read_bytes())
        if (args.reader.resolve() == args.rollback.resolve() or
                maintenance.operation_format(args.reader)[0] != capability or
                maintenance.operation_format(args.rollback)[0] < capability):
            raise ValueError('incompatible-rollback-reader')
        for key, reader in (('restoreReader', args.reader), ('rollbackReader', args.rollback)):
            proof['recovery'][key] = verified_reader(reader, source)
        if not args.apply:
            preview = assess(proof, peers, {}, False)
            return {k: preview[k]['preview'] for k in ('cn','overseas')}
        result = assess(proof, peers, {}, True, ledger=ledger, confirm=confirm)
        if result['status'] == 'complete':
            save_record(complete, dict(stamp=seal, snapshot=point, completedAt=time.time(),
                                       positions={name: tip['sequence'] for name,tip in proof['checkpoint'].items()}))
        return result


def scheduled(args):
    """One bounded pass. Only systemd supplies the production secret and paths."""
    root = args.sandbox
    if root:
        peers = private_peers(args.credentials)
        if any(urllib.parse.urlsplit(p['url']).hostname not in ('127.0.0.1', '::1') for p in peers.values()):
            raise ValueError('journal-interlock')
        backups, ledger, health = root / 'independent', root / 'journal-state', root / 'health'
        release, current = root / 'release.json', root / 'current-formal'
        lock, logs = root / 'release.lock', root / 'logs'
        health.mkdir(exist_ok=True)
    else:
        backups = Path('/var/backups/analog-canvas-formal')
        ledger = Path('/var/lib/canvas-cn-journal')
        health = Path('/var/lib/canvas-cn-journal-health')
        release = Path('/var/lib/canvas-cn-release/monitor.json')
        current = Path('/opt/analog-canvas/current-formal')
        lock, logs = RELEASE_LOCK, sibling('cloud_coverage').LOGS
    monitor = health / 'monitor.json'
    try:
        prior = json.loads(monitor.read_bytes())
    except (ValueError, OSError):
        prior = {}

    def record(status):
        now = time.time()
        since = prior.get('since', now) if prior.get('status') != 'complete' and status != 'complete' else now
        body = dict(observedAt=now, status=status, since=since)
        with tempfile.TemporaryDirectory(dir=health) as temp:
            item = Path(temp) / 'health'
            item.write_text(json.dumps(body))
            item.chmod(0o644)
            os.replace(item, monitor)

    try:
        if os.path.lexists(ledger / 'unconfirmed.json'):
            raise ValueError('journal-interlock')
        daily = next((point for point in maintenance.archive_inventory(backups) if point.kind == 'daily'), None)
        if not daily or not 0 <= time.time() - daily.captured_at.replace(tzinfo=datetime.UTC).timestamp() < CAPTURE_WINDOW:
            raise ValueError('stale-capture')
        if already_completed(ledger, stamp(daily.path)):
            record('complete')
            return dict(status='already-completed')
        info = json.loads(release.read_bytes())
        reader = current.resolve(strict=True)
        if info['serving'] != reader.name:
            raise ValueError('reader-changed')
        options = argparse.Namespace(archive=daily.path, state=ledger, reader=reader, rollback=Path(info['previous']),
                                     logs=logs, lock=lock, apply=True)
        result = maintain(options, peers if root else service_peers())
    except BlockingIOError:
        result = dict(status='busy')
    except Exception as err:
        if os.path.lexists(ledger / 'unconfirmed.json'):
            record('unconfirmed')
            raise
        if str(err) != 'waiting-cloud-coverage':
            record('failed')
            raise
        result = dict(status='waiting-cloud-coverage')
    record(result['status'])
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='command', required=True)
    verify = commands.add_parser('verify', help='verify daily backup locally without retirement authority')
    for name in ('archive', 'reader', 'rollback'):
        verify.add_argument(name, type=Path)
    verify.add_argument('--state', type=Path)
    scan = commands.add_parser('inventory')
    for name in ('data', 'backups', 'code'):
        scan.add_argument(name, type=Path)
    scan.add_argument('--release-state', type=Path)
    scan.add_argument('extra', type=Path, nargs='*')
    status = commands.add_parser('status')
    status.add_argument('credentials', type=Path)
    status.add_argument('--previous', type=Path)
    check = commands.add_parser('assess')
    for name in ('archive', 'receipt', 'reader', 'rollback', 'credentials'):
        check.add_argument(name, type=Path)
    check.add_argument('--previous', type=Path)
    check.add_argument('--apply', action='store_true')
    check.add_argument('--lock', type=Path, default=RELEASE_LOCK)
    daily = commands.add_parser('maintain', help='inspect a daily checkpoint and preview or reclaim confirmed payloads')
    for name in ('archive', 'reader', 'rollback', 'credentials'):
        daily.add_argument(name, type=Path)
    daily.add_argument('--state', required=True, type=Path)
    daily.add_argument('--lock', type=Path, default=RELEASE_LOCK)
    daily.add_argument('--logs', type=Path, default=Path('/opt/alibabacloud/hbrclient/logs'))
    daily.add_argument('--apply', action='store_true')
    automatic = commands.add_parser('automatic', help='scheduled paired maintenance with fixed production paths')
    automatic.add_argument('--sandbox', type=Path)
    automatic.add_argument('--credentials', type=Path)
    args = parser.parse_args()
    if args.command == 'automatic':
        signal.signal(signal.SIGTERM, interrupt_drill)
        result = scheduled(args)
    elif args.command == 'verify':
        signal.signal(signal.SIGTERM, interrupt_drill)
        result = local_check(args.archive, args.reader, args.rollback, args.state)
    elif args.command == 'maintain':
        result = maintain(args, private_peers(args.credentials))
    elif args.command == 'inventory':
        result = inventory(args.data, args.backups, args.code, args.extra, args.release_state)
    else:
        peers = private_peers(args.credentials)
        previous = json.loads(args.previous.read_bytes()) if getattr(args, 'previous', None) else {}
        if args.command == 'status':
            result = dict(at=time.time())
            for name in ('cn', 'overseas'):
                result[name] = journal_usage(name, request(peers[name]), previous, result['at'])
            print(json.dumps(result))
            return
        with exclusive(args.lock, peers) if args.apply else open('/dev/null', 'rb'):
            inputs = RecoveryInputs(args.archive, args.receipt, args.reader, args.rollback)
            result = assess(restore_proof(inputs), peers, previous, args.apply)
    print(json.dumps(result))


if __name__ == '__main__':
    try:
        main()
    except (ValueError, KeyError, IndexError, AttributeError, TypeError, EOFError,
            OSError, RuntimeError, subprocess.TimeoutExpired, sqlite3.Error, tarfile.TarError,
            http.client.HTTPException) as error:
        safe = {'waiting-cloud-coverage', 'archive-changed', 'reader-changed', 'unverified-checkpoint', 'journal-interlock', 'unexpected-retirement-progress', 'stale-capture', 'unsupported-restore-member', 'restore-headroom',
                'artifact-integrity', 'unindexed-artifact', 'artifact-reference',
                'invalid-archive-files', 'database-integrity', 'missing-independent-proof',
                'conflicting-restore-evidence', 'inconsistent-peer', 'inconsistent-acknowledgements',
                'backup-checksum-mismatch', 'incompatible-store-reader', 'incompatible-rollback-reader'}
        reason = str(error) if str(error) in safe else type(error).__name__
        raise SystemExit('Recovery assessment refused: ' + reason) from None
