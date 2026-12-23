"""Private, isolated regional maintenance command tests."""
import hashlib
import datetime
import os
import tarfile
import time
import importlib.util
import http.server
import shutil
import sqlite3
import threading
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

spec = importlib.util.spec_from_file_location('maintenance', Path(__file__).with_name('maintenance.py'))
maintenance = importlib.util.module_from_spec(spec)
spec.loader.exec_module(maintenance)


def run(*args, scratch=None):
    return subprocess.run([sys.executable, '-I', Path(__file__).with_name('project-checkpoint.py'), *args],
                          env=dict(os.environ, TMPDIR=str(scratch)) if scratch else None,
                          capture_output=True, text=True)


def contents(root):
    return {path: hashlib.sha256(path.read_bytes()).hexdigest() if path.is_file() else None
            for path in root.rglob('*')}


class Recovery(unittest.TestCase):
    def independent(self, prepare=None, *, operations=False):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        gallery = root / 'data/state/gallery'
        gallery.mkdir(parents=True)
        (root / 'data/artifacts').mkdir()
        with sqlite3.connect(gallery / 'fixture.sqlite') as db:
            db.executescript("""
                CREATE TABLE project_sync_meta(origin,epoch,sequence);
                INSERT INTO project_sync_meta VALUES ('cn','east',2);
                CREATE TABLE project_sync_peer(origin,epoch,sequence);
                INSERT INTO project_sync_peer VALUES ('overseas','west',4);
                CREATE TABLE project_sync_receipts(sequence,hash);
                CREATE TABLE project_sync_outbox(sequence,event_id);
                INSERT INTO project_sync_outbox VALUES (2,'tip');
                CREATE TABLE project_sync_payloads(head,chunk,payload);
                INSERT INTO project_sync_payloads VALUES ('tip',0,'private');
            """)
            db.execute("INSERT INTO project_sync_receipts VALUES (4,?)", ('a' * 64,))
        db.close()
        readers = [root / (c * 40) for c in 'ab']
        for reader in readers:
            (reader / 'worker').mkdir(parents=True)
            (reader / '.verified').touch()
            files = {'journal-reader.json': b'{"read":1}', 'worker/index.js': b'worker',
                     'project-format.json': b'{"read":92,"write":92}', 'state-version.json': b'{"version":1}'}
            if operations:
                files[maintenance.OPERATION_FORMAT] = b'{"read":1,"write":1}'
            for name, raw in files.items():
                (reader / name).write_bytes(raw)
            (reader / 'release.json').write_text(json.dumps(dict(commit=reader.name,
                files={k: hashlib.sha256(v).hexdigest() for k, v in files.items()})))
        blobs = root / 'data/artifacts/canvas-cn-formal-artifacts-v1/blobs'
        blobs.mkdir(parents=True)
        (blobs / ('a' * 80)).write_bytes(b'abc')
        bucket = root / 'data/artifacts/bucket.sqlite'
        with sqlite3.connect(bucket) as db:
            db.executescript("""
                CREATE TABLE _mf_objects(key, blob_id, size, etag);
                CREATE TABLE _mf_multipart_parts(object_key, part_number, blob_id, size, checksum_md5);
            """)
            db.execute("INSERT INTO _mf_objects VALUES('figure',?,3,'900150983cd24fb0d6963f7d28e17f72')",
                       ('a' * 80,))
        db.close()
        if prepare:
            prepare(root / 'data')
        snapshot = maintenance.Snapshot(root / 'data', root / 'backups', kind='daily')
        snapshot.prepare()
        snapshot.capture(readers[0] / 'release.json', pending=[])
        point = snapshot.publish()
        copy = shutil.copytree(point, root / 'independent' / point.name)
        receipt = root / 'offsite-restore.json'
        receipt.write_text(json.dumps(dict(verified=True, archive=copy.name,
                                           captureSha256=hashlib.sha256((copy / 'capture.json').read_bytes()).hexdigest(),
                                           sha256=(copy / 'state.sha256').read_text().split()[0])))
        return root, copy, readers, receipt

    @unittest.skipUnless(sys.platform == 'linux' and shutil.which('rsync'), 'regional Linux snapshot')
    def test_daily_inspection_proves_readability_without_claiming_cloud_coverage(self):
        root, copy, readers, receipt = self.independent()
        before = contents(root)
        result = run('verify', copy, *readers)
        self.assertEqual(result.returncode, 0, result.stderr)
        report = json.loads(result.stdout)
        self.assertEqual(contents(root), before)
        self.assertEqual((report['databases'], report['artifacts']), (1, 1))
        self.assertEqual(report['positions'], {'cn': 2, 'overseas': 4})
        self.assertNotIn('verified', report)
        self.assertNotIn('private', result.stdout)

    @unittest.skipUnless(sys.platform == 'linux' and shutil.which('rsync'), 'regional Linux snapshot')
    def test_unreferenced_blob_is_accounted_for_without_touching_it(self):
        def add_spare(data):
            (data / 'artifacts/canvas-cn-formal-artifacts-v1/blobs' / ('b' * 80)).write_bytes(b'spare')
        root, copy, readers, receipt = self.independent(add_spare)
        before = contents(root)
        result = run('verify', copy, *readers)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout)['unreferenced'], 1)
        self.assertEqual(contents(root), before)

    @unittest.skipUnless(sys.platform == 'linux' and shutil.which('rsync'), 'regional Linux snapshot')
    def test_bad_blob_with_correct_archive_digest_is_not_certified(self):
        def corrupt(data):
            next((data / 'artifacts').glob('*/blobs/*')).write_bytes(b'xyz')
        root, copy, readers, receipt = self.independent(corrupt)
        result = run('verify', copy, *readers, '--state', root)
        self.assertIn('artifact-integrity', result.stderr)
        self.assertFalse((root / 'local-check.json').exists())

    @unittest.skipUnless(sys.platform == 'linux' and shutil.which('rsync') and shutil.which('node'),
                         'regional Linux snapshot with workerd serialization')
    def test_resident_agent_reference_needs_matching_bytes_even_if_the_bucket_lost_its_row(self):
        def check(key, digest, resident=True):
            def index(data):
                entry = dict(key=key, digest=digest, complete=True, resident=resident, bytes=3)
                value = subprocess.check_output(
                    ['node', '-e', "process.stdout.write(require('node:v8').serialize(JSON.parse(process.argv[1])))",
                     json.dumps({'item': entry})])
                db = sqlite3.connect(data / 'state/session.sqlite')
                db.execute('CREATE TABLE _cf_KV(key TEXT PRIMARY KEY, value BLOB)')
                db.execute("INSERT INTO _cf_KV VALUES ('agent-artifact-index',?)", (value,))
                db.commit()
                db.close()
            root, copy, readers, receipt = self.independent(index)
            return run('verify', copy, *readers)
        abc = hashlib.sha256(b'abc').hexdigest()
        self.assertIn('artifact-reference', check('missing', abc).stderr)
        self.assertIn('artifact-reference', check('figure', 'f' * 64).stderr)
        self.assertEqual(check('expired', abc, False).returncode, 0)
        self.assertEqual(check('figure', abc).returncode, 0)

    @unittest.skipUnless(sys.platform == 'linux' and shutil.which('rsync'), 'regional Linux snapshot')
    def test_corrupt_secondary_store_leaves_no_report_or_extracted_files(self):
        def corrupt(data):
            db = sqlite3.connect(data / 'state/secondary.sqlite')
            try:
                db.execute('CREATE TABLE secondary(n)')
            finally:
                db.close()
            # The schema remains readable but the header claims a missing free page.
            with (data / 'state/secondary.sqlite').open('r+b') as header:
                header.seek(36)
                header.write((1).to_bytes(4, 'big'))
        root, copy, readers, receipt = self.independent(corrupt)
        args = ['verify', copy, *readers]
        scratch = root / 'scratch'
        scratch.mkdir()
        before = contents(root)
        result = run(*args, scratch=scratch)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('database-integrity', result.stderr)
        self.assertEqual(contents(root), before)
        self.assertNotIn('private-image', result.stderr)

    @unittest.skipUnless(sys.platform == 'linux' and shutil.which('rsync'), 'regional Linux snapshot')
    def test_interrupted_drill_discards_the_partial_restore_and_can_retry(self):
        def pad(data):
            with (data / 'state/padding').open('wb') as stream:
                stream.truncate(8 * 1024 * 1024)
        root, copy, readers, receipt = self.independent(pad)
        scratch = root / 'scratch'
        scratch.mkdir()
        report = root / 'local-check.json'
        args = ['verify', copy, *readers, '--state', root]
        with subprocess.Popen([sys.executable, '-I', Path(__file__).with_name('project-checkpoint.py'), *args],
                              env=dict(os.environ, TMPDIR=str(scratch)), stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE) as process:
            deadline = time.monotonic() + 10
            while not any(scratch.glob('*/state')) and process.poll() is None and time.monotonic() < deadline:
                time.sleep(.002)
            process.terminate()
            process.communicate(timeout=10)
            self.assertNotEqual(process.returncode, 0)
        self.assertFalse(report.exists())
        self.assertEqual(list(scratch.iterdir()), [])
        self.assertEqual(run(*args, scratch=scratch).returncode, 0)
        self.assertTrue(report.is_file())

    @unittest.skipUnless(sys.platform == 'linux' and shutil.which('rsync'), 'regional Linux snapshot')
    def test_stale_daily_is_not_eligible(self):
        root, copy, readers, receipt = self.independent()
        marker = copy / 'capture.json'
        old = datetime.datetime.now(datetime.UTC) - datetime.timedelta(hours=27)
        marker.write_text(json.dumps(dict(json.loads(marker.read_bytes()),
                                          capturedAt=old.strftime('%Y%m%dT%H%M%SZ'))))
        self.assertIn('stale-capture', run('verify', copy, *readers).stderr)

    @unittest.skipUnless(sys.platform == 'linux' and shutil.which('rsync'), 'regional Linux snapshot')
    def test_escaping_member_is_refused_before_publication(self):
        root, copy, readers, receipt = self.independent()
        bundle = copy / 'state.tar.gz'
        with tarfile.open(bundle, 'w:gz') as out:
            out.addfile(tarfile.TarInfo('../escape'))
        digest = hashlib.sha256(bundle.read_bytes()).hexdigest()
        (copy / 'state.sha256').write_text(digest + '  state.tar.gz')
        receipt.write_text(json.dumps(dict(json.loads(receipt.read_bytes()), sha256=digest)))
        result = run('verify', copy, *readers)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('unsupported-restore-member', result.stderr)

    @unittest.skipUnless(sys.platform == 'linux' and shutil.which('rsync'), 'regional Linux snapshot')
    def test_both_dry_runs_follow_independent_daily_restore_and_recheck_before_each_batch(self):
        root, copy, readers, receipt = self.independent(operations=True)
        calls = []
        fenced = set()
        behind = {}
        automated = [False]
        drop = []
        refuse = []
        variation = {}
        remaining = {'cn': 2, 'overseas': 2}

        class Peer(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def answer(self, value):
                self.send_response(200)
                self.end_headers()
                self.wfile.write(json.dumps(value).encode())

            def do_GET(self):
                origin = self.headers['Authorization'].split()[1]
                self.answer(dict(origin=origin, epoch='east' if origin == 'cn' else 'west',
                                 sequence=6 if automated[0] else 5, acknowledged=5, compactedThrough=0, journalReader=1,
                                 journalBytes=200, journalLimitBytes=500, oldestPendingAt=None,
                                 received=dict(origin='overseas' if origin == 'cn' else 'cn',
                                               epoch='west' if origin == 'cn' else 'east',
                                               sequence=behind.get(origin, 5), hash='c' * 64),
                                 fenced=origin in fenced))

            def do_POST(self):
                request = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
                calls.append(request)
                east = self.headers['Authorization'] == 'Bearer cn-admin'
                region = 'cn' if east else 'overseas'
                count = 1
                if automated[0]:
                    count = remaining[region]
                    if not request['dryRun']:
                        if refuse:
                            refuse.pop()
                            self.send_response(409)
                            self.end_headers()
                            self.wfile.write(b'{"error":"unverified-checkpoint"}')
                            return
                        count = variation.pop(region, min(1, count))
                        remaining[region] = max(0, remaining[region] - count) if count else 0
                        if drop:
                            drop.pop()
                            return
                self.answer(dict(events=count, bytes=count * 55, outboundThrough=2 if east else 4,
                                 inboundThrough=4 if east else 2))

        server = http.server.HTTPServer(('127.0.0.1', 0), Peer)
        self.addCleanup(server.server_close)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.shutdown)
        peers = root / 'peers'
        peers.write_text(json.dumps({name: dict(url=f'http://127.0.0.1:{server.server_port}',
                                                status=name, admin=name + '-admin')
                                     for name in ('cn', 'overseas')}))
        peers.chmod(0o600)
        previous = root / 'previous'
        baseline = run('status', peers)
        self.assertEqual(baseline.returncode, 0, baseline.stderr)
        self.assertFalse(calls)
        report = json.loads(baseline.stdout)
        report['cn']['journalBytes'] = 150
        report['overseas']['epoch'] = 'old'
        previous.write_text(json.dumps(report))
        args = ['assess', copy, receipt, *readers, peers, '--previous', previous]
        before = contents(root)
        result = run(*args)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(contents(root), before)
        self.assertEqual([call['dryRun'] for call in calls], [True, True])
        self.assertEqual(calls[0]['checkpoint']['cn']['hash'], hashlib.sha256(b'private').hexdigest())
        self.assertEqual(json.loads(result.stdout)['cn']['remainingBytes'], 300)
        self.assertEqual(json.loads(result.stdout)['cn']['growthBytes'], 50)
        self.assertIsNone(json.loads(result.stdout)['overseas']['growthBytes'])
        self.assertNotIn('private', result.stdout)
        self.assertNotIn('admin', result.stdout)
        lock = root / 'release.lock'
        lock.touch()
        args.extend(['--apply', '--lock', lock])
        fenced.add('overseas')
        self.assertNotEqual(run(*args).returncode, 0)
        self.assertTrue(all(call['dryRun'] for call in calls))
        fenced.clear()
        behind['cn'] = 1
        self.assertNotEqual(run(*args).returncode, 0)
        self.assertTrue(all(call['dryRun'] for call in calls))
        behind.clear()
        behind['overseas'] = 4  # Above the archive at 2, below the durable acknowledgement at 5.
        self.assertNotEqual(run(*args).returncode, 0)
        self.assertTrue(all(call['dryRun'] for call in calls))
        behind.clear()
        result = run(*args)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual([call['dryRun'] for call in calls[-4:]], [True, True, False, False])
        self.assertEqual(calls[-1]['recovery']['journalReader'], 1)
        calls.clear()
        ledger = root / 'journal-state'
        ledger.mkdir(mode=0o700)
        logs = root / 'logs'
        logs.mkdir()
        maintain = ['maintain', copy, *readers, peers, '--state', ledger,
                    '--lock', lock, '--logs', logs, '--apply']
        (root / 'current-formal').symlink_to(readers[0])
        (root / 'instance-id').write_text('i-test')
        self.assertEqual(run('verify', copy, *readers, '--state', ledger).returncode, 0)
        automated[0] = True
        # Only a completed snapshot of these immutable files qualifies.
        time.sleep(1.01)
        def cloud(ack=True, skipped=0, **changes):
            now = int(time.time())
            msg = dict({'@type': 'CreateSnapshotRequest'}, requestId='request', status='COMPLETE',
                       sourceType='ECS_FILE', path='/', include='', exclude='["/dev/"]',
                       errorFile='', instanceId='i-test', regionId='cn-hangzhou', isSubSnapshot=False,
                       snapshotHash='a'*64, startTime=now, completeTime=now, jobId='job-123',
                       planId='plan-123', retention=30, filesDone=6, filesTotal=6,
                       dirsDone=1, dirsTotal=1, itemsDone=7, itemsTotal=7, bytesDone=33, bytesTotal=33)
            msg.update(changes)
            def line(way, obj):
                return 'msg=' + json.dumps('[MQ] msg ' + way + ': ' + json.dumps(obj))
            lines = [line('sent', msg)]
            if ack:
                lines.append(line('got', {'@type': 'CreateSnapshotResponse', 'requestId':'request', 'Env':None}))
            lines.append(line('sent', {'@type':'UpdateBackupJobRequest','jobId':'job-123','status':'COMPLETE'}))
            (logs / 'hbrclient.log').write_text('\n'.join(lines))
            (logs / 'backup_plan-123.log').write_text(
                'msg="main args --jobid job-123_0" pid=7\n'
                'msg="first target item [/], include filter : [], exclude filter : [/dev/]" pid=7\n'
                'msg="Report data info : &{BackupSourceId:/ SnapshotId:job-123_0 SnapshotHash:' +
                'a'*64 + '}" pid=7\nmsg="Succeeded to UpdateSnapshotProgress, progress: &{Percent:100% '
                f'ErrorCount:0 SkippedFiles:{skipped} SkippedDirs:0}}" pid=7\nmsg="runBackup successful" pid=7')
        for kwargs in [dict(ack=False), dict(skipped=1), dict(instanceId='i-other'),
                       dict(exclude='["/tmp/"]'), dict(exclude='{}'), dict(startTime=1), dict(status='PARTIAL_COMPLETE')]:
            cloud(**kwargs)
            self.assertNotEqual(run(*maintain).returncode, 0)
        self.assertFalse(calls)
        cloud()
        import fcntl
        with lock.open('rb') as held:
            fcntl.flock(held, fcntl.LOCK_EX)
            self.assertNotEqual(run(*maintain).returncode, 0)
            self.assertFalse(calls)
        scheduled = ['automatic', '--sandbox', root, '--credentials', peers]
        (root / 'release.json').write_text(json.dumps(dict(serving=readers[0].name, previous=str(readers[1]))))
        health = root / 'health' / 'monitor.json'
        cloud(ack=False)
        waiting = run(*scheduled)
        self.assertEqual(waiting.returncode, 0, waiting.stderr)
        self.assertEqual(json.loads(health.read_text())['status'], 'waiting-cloud-coverage')
        self.assertFalse(calls)
        cloud()
        # Both older readers agree with one another but cannot read this archive.
        older = []
        for name in 'cd':
            old = shutil.copytree(readers[0], root / (name * 40))
            (old / maintenance.OPERATION_FORMAT).unlink()
            content = json.loads((old / 'release.json').read_text())
            del content['files'][maintenance.OPERATION_FORMAT]
            (old / 'release.json').write_text(json.dumps(dict(content, commit=old.name)))
            older.append(old)
        (root / 'current-formal').unlink()
        (root / 'current-formal').symlink_to(older[0])
        self.assertNotEqual(run('maintain', copy, *older, *maintain[4:]).returncode, 0)
        self.assertFalse(calls)
        (root / 'current-formal').unlink()
        (root / 'current-formal').symlink_to(readers[0])
        result = run(*scheduled)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(health.read_text())['status'], 'complete')
        self.assertNotIn('epoch', health.read_text())
        self.assertEqual(json.loads(result.stdout)['events'], {'cn': 2, 'overseas': 2})
        self.assertEqual([c['dryRun'] for c in calls], [True, True, False, False, False, False, True, True])
        calls.clear()
        replay = run(*maintain)
        self.assertEqual(json.loads(replay.stdout)['status'], 'already-completed')
        self.assertFalse(calls)
        (ledger / 'complete.json').unlink()
        remaining.update(cn=1, overseas=1)
        refuse.append(True)
        refusal = run(*maintain)
        self.assertNotEqual(refusal.returncode, 0)
        self.assertFalse((ledger / 'unconfirmed.json').exists())
        variation.update(cn=2, overseas=0)
        changed = run(*maintain)
        self.assertEqual(changed.returncode, 0, changed.stderr)
        self.assertEqual(json.loads(changed.stdout)['events'], {'cn': 2, 'overseas': 0})
        (ledger / 'complete.json').unlink()
        calls.clear()
        remaining.update(cn=3, overseas=1)
        drop.append(True)
        self.assertNotEqual(run(*maintain).returncode, 0)
        self.assertEqual([c['dryRun'] for c in calls], [True, True, False])
        self.assertTrue((ledger / 'unconfirmed.json').is_file())
        calls.clear()
        self.assertNotEqual(run(*scheduled).returncode, 0)
        self.assertEqual(json.loads(health.read_text())['status'], 'unconfirmed')
        self.assertFalse(calls)
        self.assertNotEqual(run(*maintain).returncode, 0)
        self.assertFalse(calls)
        (readers[1] / '.verified').unlink()
        self.assertNotEqual(run(*args).returncode, 0)
        (readers[1] / '.verified').touch()
        marker = copy / 'capture.json'
        original = marker.read_bytes()
        marker.write_text(json.dumps({**json.loads(original), 'kind': 'release'}))
        self.assertNotEqual(run(*args).returncode, 0)
        marker.write_bytes(original)
        (copy / 'state.tar.gz').write_bytes(b'bad')
        self.assertNotEqual(run(*args).returncode, 0)
        self.assertFalse(calls)

    @unittest.skipUnless(sys.platform == 'linux', 'regional Linux allocated blocks')
    def test_inventory_shows_only_verified_rotation_candidates_with_pins(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for name in ('data', 'backups', 'code'):
                (root / name).mkdir()
            for day in range(1, 5):
                stamp = f'2026110{day}T000000Z'
                point = root / 'backups' / (stamp + f'-daily00{day}')
                point.mkdir()
                manifest = json.dumps({'commit': 'a' * 40}).encode()
                (point / 'release.json').write_bytes(manifest)
                (point / 'state.tar.gz').write_bytes(b'fixture')
                (point / 'state.sha256').write_text(hashlib.sha256(b'fixture').hexdigest() + '  state.tar.gz')
                (point / 'capture.json').write_text(json.dumps(dict(kind='daily', capturedAt=stamp,
                    releaseSha256=hashlib.sha256(manifest).hexdigest())))
            state = root / 'release.json'
            state.write_text(json.dumps({'archiveCaptures': ['daily001']}))
            args = ['inventory', root / 'data', root / 'backups', root / 'code', '--release-state', state]
            before = contents(root)
            result = run(*args)
            self.assertEqual(result.returncode, 0, result.stderr)
            rows = json.loads(result.stdout)['items']
            self.assertEqual([r['path'][-8:] for r in rows if r['eligible']], ['daily002'])
            self.assertEqual(before, contents(root))
            marker = point / 'capture.json'
            original = marker.read_bytes()
            marker.write_text(json.dumps({**json.loads(original), 'capturedAt': '20991201T000000Z'}))
            self.assertFalse(any(r['eligible'] for r in json.loads(run(*args).stdout)['items']))
            maintenance.Snapshot(root / 'data', root / 'backups').admit_capture()
            self.assertEqual(len(list((root / 'backups').glob('20*'))), 4)
            marker.write_bytes(original)
            (point / 'state.tar.gz').write_bytes(b'corrupt')
            self.assertFalse(any(r['eligible'] for r in json.loads(run(*args).stdout)['items']))

    @unittest.skipUnless(sys.platform == 'linux', 'regional Linux allocated blocks')
    def test_private_inventory_keeps_unknown_and_active_material(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for name in ('data/state', 'data/artifacts', 'code/build', 'backups/.incomplete.seed0001',
                         'backups/.incomplete.seal0001', 'extra/preview', 'extra/incident', 'extra/restore',
                         'extra/reconciliation', 'extra/mystery'):
                path = root / name
                path.mkdir(parents=True)
                (path / 'data').write_bytes(b'private-content')
            (root / 'backups/.incomplete.seed0001/seed').touch()
            (root / 'backups/.incomplete.seal0001/capture.json').touch()
            before = contents(root)
            result = run('inventory', root / 'data', root / 'backups', root / 'code', root / 'extra')
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertNotIn('private-content', result.stdout)
            rows = json.loads(result.stdout)['items']
            self.assertEqual({item['purpose'] for item in rows}, {
                'state', 'artifacts', 'code', 'seed', 'sealed', 'preview', 'incident',
                'restore', 'reconciliation', 'unknown'})
            for item in rows:
                self.assertGreaterEqual(item['ageSeconds'], 0)
                self.assertTrue(item['protectedBy'])
                self.assertFalse(item['eligible'])
                if hasattr(root.stat(), 'st_blocks'):
                    self.assertGreater(item['allocatedBytes'], 0)
                if item['purpose'] == 'unknown':
                    self.assertEqual(item['owner'], 'unknown')
            self.assertEqual(contents(root), before)


if __name__ == '__main__':
    unittest.main()
