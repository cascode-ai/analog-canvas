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
    def independent(self, prepare=None):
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
        snapshot.capture(readers[0] / 'release.json')
        point = snapshot.publish()
        copy = shutil.copytree(point, root / 'independent' / point.name)
        receipt = root / 'offsite-restore.json'
        receipt.write_text(json.dumps(dict(verified=True, archive=copy.name,
                                           captureSha256=hashlib.sha256((copy / 'capture.json').read_bytes()).hexdigest(),
                                           sha256=(copy / 'state.sha256').read_text().split()[0])))
        return root, copy, readers, receipt

    def drill(self, root, copy, readers, receipt):
        expected = json.loads(receipt.read_bytes())
        del expected['verified']
        job = root / 'restore-job.json'
        job.write_text(json.dumps(dict(expected, source='i-source', target='i-isolated',
                                       region='cn-hangzhou', point='point-1', job='restore-1', status='completed')))
        identity = root / 'instance-id'
        identity.write_text('i-isolated\n')
        return ['drill', copy, job, *readers, '--identity', identity]

    @unittest.skipUnless(sys.platform == 'linux' and shutil.which('rsync'), 'regional Linux snapshot')
    def test_offline_drill_requires_an_independent_point_and_checks_its_databases(self):
        root, copy, readers, receipt = self.independent()
        args = self.drill(root, copy, readers, receipt)
        before = contents(root)
        output = root / 'report'
        result = run(*args, '--output', output)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn('i-isolated', result.stdout)
        self.assertNotIn('point-1', result.stdout)
        report = json.loads(output.read_bytes())
        output.unlink()
        self.assertEqual(contents(root), before)
        self.assertEqual((report['databases'], report['artifacts']), (1, 1))
        self.assertEqual(report['point'], 'point-1')
        self.assertNotIn('verified', report)
        self.assertNotIn('private', result.stdout)
        args[-1].write_text('i-source')
        self.assertNotEqual(run(*args, '--output', output).returncode, 0)
        self.assertFalse(output.exists())

    @unittest.skipUnless(sys.platform == 'linux' and shutil.which('rsync'), 'regional Linux snapshot')
    def test_bad_blob_with_correct_archive_digest_is_not_certified(self):
        def corrupt(data):
            next((data / 'artifacts').glob('*/blobs/*')).write_bytes(b'xyz')
        root, copy, readers, receipt = self.independent(corrupt)
        output = root / 'report'
        result = run(*self.drill(root, copy, readers, receipt), '--output', output)
        self.assertIn('artifact-integrity', result.stderr)
        self.assertFalse(output.exists())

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
            return run(*self.drill(root, copy, readers, receipt), '--output', root / 'report')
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
        args = self.drill(root, copy, readers, receipt)
        scratch = root / 'scratch'
        scratch.mkdir()
        before = contents(root)
        result = run(*args, '--output', root / 'failed.json', scratch=scratch)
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
        report = root / 'report'
        args = [*self.drill(root, copy, readers, receipt), '--output', report]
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

    def aged_point(self, age):
        root, copy, readers, receipt = self.independent()
        marker = copy / 'capture.json'
        old = datetime.datetime.now(datetime.UTC) - age
        marker.write_text(json.dumps(dict(json.loads(marker.read_bytes()),
                                          capturedAt=old.strftime('%Y%m%dT%H%M%SZ'))))
        receipt.write_text(json.dumps(dict(json.loads(receipt.read_bytes()),
                                           captureSha256=hashlib.sha256(marker.read_bytes()).hexdigest())))
        return root, copy, readers, self.drill(root, copy, readers, receipt)

    @unittest.skipUnless(sys.platform == 'linux' and shutil.which('rsync'), 'regional Linux snapshot')
    def test_stale_cloud_copy_can_be_rehearsed_but_cannot_pass_journal_preflight(self):
        root, copy, readers, drill = self.aged_point(datetime.timedelta(hours=27))
        output = root / 'report'
        self.assertEqual(run(*drill, '--output', output).returncode, 0)
        issued = root / 'issued'
        result = run('certify', copy, drill[2], *readers, output, issued)
        self.assertEqual(result.returncode, 0, result.stderr)
        credentials = root / 'status'
        credentials.write_text('{}')
        credentials.chmod(0o600)
        denied = run('preflight', copy, issued, *readers, credentials, '--job', drill[2])
        self.assertNotEqual(denied.returncode, 0)
        self.assertIn('stale-capture', denied.stderr)

    @unittest.skipUnless(sys.platform == 'linux' and shutil.which('rsync'), 'regional Linux snapshot')
    def test_escaping_member_is_refused_before_publication(self):
        root, copy, readers, receipt = self.independent()
        bundle = copy / 'state.tar.gz'
        with tarfile.open(bundle, 'w:gz') as out:
            out.addfile(tarfile.TarInfo('../escape'))
        digest = hashlib.sha256(bundle.read_bytes()).hexdigest()
        (copy / 'state.sha256').write_text(digest + '  state.tar.gz')
        receipt.write_text(json.dumps(dict(json.loads(receipt.read_bytes()), sha256=digest)))
        result = run(*self.drill(root, copy, readers, receipt), '--output', root / 'report')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('unsupported-restore-member', result.stderr)

    @unittest.skipUnless(sys.platform == 'linux' and shutil.which('rsync'), 'regional Linux snapshot')
    def test_weekly_job_cannot_repeat_an_expired_snapshot_as_current(self):
        root, _, _, drill = self.aged_point(datetime.timedelta(days=8))
        drill.extend(['--output', root / 'report'])
        self.assertIn('stale-capture', run(*drill, '--weekly').stderr)
        self.assertEqual(run(*drill).returncode, 0)

    @unittest.skipUnless(sys.platform == 'linux' and shutil.which('rsync'), 'regional Linux snapshot')
    def test_controller_issues_a_private_receipt_only_after_matching_a_complete_drill(self):
        root, copy, readers, receipt = self.independent()
        drill = self.drill(root, copy, readers, receipt)
        candidate = root / 'candidate.json'
        summary = run(*drill, '--output', candidate)
        self.assertEqual(summary.returncode, 0, summary.stderr)
        report = json.loads(candidate.read_bytes())
        issued = root / 'new-receipt.json'
        certify = ['certify', copy, drill[2], *readers, candidate, issued]
        candidate.write_text(json.dumps(dict(report, point='unrelated')))
        self.assertNotEqual(run(*certify).returncode, 0)
        self.assertFalse(issued.exists())
        candidate.write_text(json.dumps(report))
        result = run(*certify)
        self.assertEqual(result.returncode, 0, result.stderr)
        actual = json.loads(issued.read_text())
        self.assertTrue(actual['verified'])
        self.assertEqual(actual['captureSha256'], report['captureSha256'])
        self.assertEqual(issued.stat().st_mode & 0o777, 0o600)
        first = issued.stat().st_ino
        self.assertEqual(run(*certify).returncode, 0)
        self.assertEqual(issued.stat().st_ino, first)
        issued.write_text('previous')
        self.assertNotEqual(run(*certify).returncode, 0)
        self.assertEqual(issued.read_text(), 'previous')

    @unittest.skipUnless(sys.platform == 'linux' and shutil.which('rsync'), 'regional Linux snapshot')
    def test_bind_only_a_complete_cloud_job_on_the_selected_client(self):
        root, copy, readers, receipt = self.independent()
        drill = self.drill(root, copy, readers, receipt)
        expectation = json.loads(drill[2].read_bytes())
        del expectation['status']
        plan, cloud, bound = root / 'plan', root / 'cloud', root / 'bound'
        plan.write_text(json.dumps(dict(expectation, targetClient='c-isolated', targetPath='/restore/unique')))
        job = dict(RestoreId='restore-1', SnapshotId='point-1', SourceInstanceId='i-source',
                   TargetClientId='c-isolated', TargetPath='/restore/unique', Status='COMPLETE',
                   SourceType='ECS_FILE', RestoreType='ECS_FILE')
        def bind(**changes):
            cloud.write_text(json.dumps(dict(Success=True, Code='200',
                                             RestoreJobs=dict(RestoreJob=[dict(job, **changes)]))))
            return run('bind', plan, cloud, bound)
        self.assertNotEqual(bind(Status='PARTIAL_COMPLETE').returncode, 0)
        self.assertNotEqual(bind(TargetClientId='c-unrelated').returncode, 0)
        self.assertNotEqual(bind(TargetInstanceId='i-source').returncode, 0)
        self.assertFalse(bound.exists())
        result = bind()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn('i-source', result.stdout)
        self.assertEqual(json.loads(bound.read_text()), json.loads(drill[2].read_text()))

    @unittest.skipUnless(sys.platform == 'linux' and shutil.which('rsync'), 'regional Linux snapshot')
    def test_both_dry_runs_follow_independent_daily_restore_and_recheck_before_each_batch(self):
        root, copy, readers, receipt = self.independent()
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
        only_status = root / 'observer'
        only_status.write_text(json.dumps({name: {k: p[k] for k in ('url', 'status')}
                                           for name, p in json.loads(peers.read_text()).items()}))
        only_status.chmod(0o600)
        drill = self.drill(root, copy, readers, receipt)
        report, issued = root / 'offline', root / 'certified'
        self.assertEqual(run(*drill, '--output', report).returncode, 0)
        self.assertEqual(run('certify', copy, drill[2], *readers, report, issued).returncode, 0)
        check = ['preflight', copy, issued, *readers, only_status, '--job', drill[2]]
        observer = run(*check)
        self.assertEqual(observer.returncode, 0, observer.stderr)
        self.assertEqual(json.loads(observer.stdout)['positions'], {'cn': 2, 'overseas': 4})
        mismatch = root / 'different-job'
        mismatch.write_text(json.dumps(dict(json.loads(drill[2].read_bytes()), point='another-point')))
        self.assertNotEqual(run(*check[:-1], mismatch).returncode, 0)
        fenced.add('cn')
        self.assertNotEqual(run(*check).returncode, 0)
        fenced.clear()
        self.assertNotEqual(run(*check, '--apply').returncode, 0)
        self.assertFalse(calls)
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
        maintain = ['maintain', copy, issued, *readers, peers, '--job', drill[2],
                    '--state', ledger, '--lock', lock]
        self.assertNotEqual(run(*maintain, '--job', mismatch).returncode, 0)
        self.assertFalse(calls)
        automated[0] = True
        # The lock holder has to attest the release serving on the domestic host.
        current = lock.parent / 'current-formal'
        current.symlink_to(readers[1])
        self.assertNotEqual(run(*maintain).returncode, 0)
        self.assertFalse(calls)
        current.unlink()
        current.symlink_to(readers[0])
        import fcntl
        with lock.open('rb') as held:
            fcntl.flock(held, fcntl.LOCK_EX)
            self.assertNotEqual(run(*maintain).returncode, 0)
            self.assertFalse(calls)
        result = run(*maintain)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout)['events'], {'cn': 2, 'overseas': 2})
        self.assertEqual([c['dryRun'] for c in calls], [True, True, False, False, False, False, True, True])
        calls.clear()
        replay = run(*maintain)
        self.assertEqual(json.loads(replay.stdout)['status'], 'already-completed')
        done = next(ledger.glob('*.done'))
        done.write_text(json.dumps(dict(capturedAt=time.time() - 8 * 86400)))
        self.assertIn('stale-capture', run(*maintain).stderr)
        self.assertFalse(calls)
        # A separate controller state simulates the first run at a new point.
        ledger = root / 'next-ledger'
        ledger.mkdir(mode=0o700)
        maintain[maintain.index('--state') + 1] = ledger
        remaining.update(cn=1, overseas=1)
        refuse.append(True)
        refusal = run(*maintain)
        self.assertNotEqual(refusal.returncode, 0)
        self.assertFalse((ledger / 'unconfirmed.json').exists())
        variation.update(cn=2, overseas=0)
        changed = run(*maintain)
        self.assertEqual(changed.returncode, 0, changed.stderr)
        self.assertEqual(json.loads(changed.stdout)['events'], {'cn': 2, 'overseas': 0})
        ledger = root / 'lost-reply'
        ledger.mkdir(mode=0o700)
        maintain[maintain.index('--state') + 1] = ledger
        calls.clear()
        remaining.update(cn=3, overseas=1)
        drop.append(True)
        self.assertNotEqual(run(*maintain).returncode, 0)
        self.assertEqual([c['dryRun'] for c in calls], [True, True, False])
        self.assertTrue((ledger / 'unconfirmed.json').is_file())
        calls.clear()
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
