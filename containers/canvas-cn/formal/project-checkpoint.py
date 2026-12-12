#!/usr/bin/env python3
"""Private storage inventory, independent Project restore and paired journal maintenance."""
import datetime
import re
import tarfile
import tempfile
import urllib.parse
import urllib.request
import argparse
import importlib.util
import shutil
import stat
import time
import gzip
import hashlib
import json
from pathlib import Path
import sqlite3
from typing import NamedTuple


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
    with sqlite3.connect(path.as_uri() + '?mode=ro', uri=True) as db:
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


def restore_proof(inputs):
    archive, receipt, reader, rollback = inputs
    # Provenance comes from the private off-host restore receipt, never from the filename.
    proof = json.loads(receipt.read_bytes())
    manifest = (archive / 'release.json').read_bytes()
    marker = maintenance.capture_record(archive, manifest)
    if (not marker or proof['verified'] is not True or proof['archive'] != archive.name or
            proof['captureSha256'] != hashlib.sha256((archive / 'capture.json').read_bytes()).hexdigest() or
            proof['sha256'] != (archive / 'state.sha256').read_text().split()[0]):
        raise ValueError('missing-independent-proof')
    captured = datetime.datetime.strptime(marker['capturedAt'], '%Y%m%dT%H%M%SZ').replace(tzinfo=datetime.UTC)
    if not 0 <= time.time() - captured.timestamp() <= 26 * 3600:
        raise ValueError('stale-capture')
    source = json.loads(manifest)
    readers = [verified_reader(path, source) for path in (reader, rollback)]
    if (archive / 'state.tar.gz').is_symlink() or (archive / 'state.sha256').is_symlink():
        raise ValueError('linked-archive')
    identity = maintenance.seed_identity((archive / 'state.tar.gz').stat())
    maintenance.verify_operation_restore(archive, reader)
    if maintenance.operation_format(rollback)[0] < maintenance.operation_format(reader)[0]:
        raise ValueError('incompatible-rollback-reader')
    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory)
        with tarfile.open(archive / 'state.tar.gz', 'r:gz') as bundle:
            for item in bundle:
                if not (item.isfile() or item.isdir()):
                    raise ValueError('unsupported-restore-member')
                if item.size + maintenance.DISK_RESERVE > shutil.disk_usage(root).free:
                    raise ValueError('restore-headroom')
                bundle.extract(item, root, filter='data')
        if identity != maintenance.seed_identity((archive / 'state.tar.gz').stat()):
            raise ValueError('archive-changed')
        if not (root / 'artifacts').is_dir():
            raise ValueError('missing-artifacts')
        checkpoint = single_checkpoint((root / 'state').rglob('*.sqlite'))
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
    with opener.open(req, timeout=15) as response:
        return json.loads(response.read(8192))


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
    if credentials.stat().st_mode & 0o077:
        raise ValueError('private-credentials-required')
    return json.loads(credentials.read_bytes())


def assess(inputs, peers, previous, apply):
    proof = restore_proof(inputs)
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
        if (value['outboundThrough'] != positions[name]['sequence'] or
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
    if apply:
        for name, other in streams:
            paired_status()
            report[name]['applied'] = batch(name, other, False)
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='command', required=True)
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
    check.add_argument('--lock', type=Path, default=Path('/run/lock/canvas-cn-formal-release.lock'))
    args = parser.parse_args()
    if args.command == 'inventory':
        result = inventory(args.data, args.backups, args.code, args.extra, args.release_state)
    else:
        import fcntl
        previous = json.loads(args.previous.read_bytes()) if args.previous else {}
        peers = private_peers(args.credentials)
        if args.command == 'status':
            result = dict(at=time.time())
            for name in ('cn', 'overseas'):
                result[name] = journal_usage(name, request(peers[name]), previous, result['at'])
            print(json.dumps(result))
            return
        if args.apply and args.lock != Path('/run/lock/canvas-cn-formal-release.lock'):
            if not all(urllib.parse.urlsplit(p['url']).hostname in ('127.0.0.1', '::1')
                       for p in peers.values()):
                parser.error('custom locks require isolated loopback peers')
        with args.lock.open('rb') if args.apply else open('/dev/null', 'rb') as lock:
            if args.apply:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            inputs = RecoveryInputs(args.archive, args.receipt, args.reader, args.rollback)
            result = assess(inputs, peers, previous, args.apply)
    print(json.dumps(result))


if __name__ == '__main__':
    try:
        main()
    except (ValueError, KeyError, TypeError, OSError, RuntimeError, sqlite3.Error, tarfile.TarError) as error:
        raise SystemExit('Recovery assessment refused: ' + type(error).__name__) from None
