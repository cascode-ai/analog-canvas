"""Private, isolated regional maintenance command tests."""
import hashlib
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


def run(*args):
    return subprocess.run([sys.executable, '-I', Path(__file__).with_name('project-checkpoint.py'), *args],
                          capture_output=True, text=True)


def contents(root):
    return {path: hashlib.sha256(path.read_bytes()).hexdigest() if path.is_file() else None
            for path in root.rglob('*')}


class Recovery(unittest.TestCase):
    @unittest.skipUnless(sys.platform == 'linux' and shutil.which('rsync'), 'regional Linux snapshot')
    def test_both_dry_runs_follow_independent_daily_restore_and_recheck_before_each_batch(self):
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
        snapshot = maintenance.Snapshot(root / 'data', root / 'backups', kind='daily')
        snapshot.prepare()
        snapshot.capture(readers[0] / 'release.json')
        point = snapshot.publish()
        copy = shutil.copytree(point, root / 'independent' / point.name)
        receipt = root / 'offsite-restore.json'
        receipt.write_text(json.dumps(dict(verified=True, archive=copy.name,
                                           captureSha256=hashlib.sha256((copy / 'capture.json').read_bytes()).hexdigest(),
                                           sha256=(copy / 'state.sha256').read_text().split()[0])))
        calls = []
        fenced = set()
        behind = {}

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
                                 sequence=5, acknowledged=5, compactedThrough=0, journalReader=1,
                                 journalBytes=200, journalLimitBytes=500, oldestPendingAt=None,
                                 received=dict(origin='overseas' if origin == 'cn' else 'cn',
                                               epoch='west' if origin == 'cn' else 'east',
                                               sequence=behind.get(origin, 5), hash='c' * 64),
                                 fenced=origin in fenced))

            def do_POST(self):
                request = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
                calls.append(request)
                east = self.headers['Authorization'] == 'Bearer cn-admin'
                self.answer(dict(events=1, bytes=55, outboundThrough=2 if east else 4,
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
