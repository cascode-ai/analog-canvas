"""Exercise the release runner against an in-memory Production and host."""
import argparse
import gzip
import hashlib
import importlib.util
import json
import os
import pathlib
import re
import tempfile
import unittest
import urllib.error
from contextlib import nullcontext
from types import SimpleNamespace
from unittest.mock import patch

spec = importlib.util.spec_from_file_location(
    'release', pathlib.Path(__file__).with_name('canvas-cn-release.py'))
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)
OLD = 'a' * 40
NEW = 'b' * 40
check_readiness = release.smoke


def digest(data):
    return hashlib.sha256(data).hexdigest()


class FakeProduction:
    def __init__(self, files, commit=NEW):
        self.served = {}
        self.requests = []
        manifest_files = {}
        for path, data in files.items():
            manifest_files[path] = digest(data)
            if path.startswith('assets/assets/'):
                self.served['/assets/' + path[len('assets/assets/'):]] = data
            elif path.startswith('assets/'):
                self.served[f'/regional-release/{commit}/root/' + path[len('assets/'):] + '.bin'] = data
            else:
                self.served[f'/regional-release/{commit}/' + path] = data
        manifest = {'schemaVersion': 1, 'commit': commit, 'files': manifest_files, 'sources': {
            'assets/assets/': '/assets/', 'assets/': f'/regional-release/{commit}/root/{{path}}.bin',
            '': f'/regional-release/{commit}/'}}
        text = json.dumps(manifest).encode()
        self.served[f'/regional-release/{commit}/release.json'] = text
        pointer = {
            'commit': commit, 'manifest': f'/regional-release/{commit}/release.json',
            'sha256': digest(text), 'attempt': '123-1'}
        self.served['/regional-release/current.json'] = json.dumps(pointer).encode()
        self.proof_path = f"/api/regional-release/verification/{commit}/{digest(text)}/123-1"
        self.proof = json.dumps({'schemaVersion': 1, 'commit': commit,
                                'sha256': digest(text), 'attempt': '123-1', 'verified': True}).encode()
        self.served[self.proof_path] = self.proof

    def get(self, path, limit=0):
        self.requests.append(path)
        if path not in self.served:
            raise urllib.error.HTTPError('https://example.test' + path, 404, 'missing', {}, None)
        return self.served[path]


class FakeHost:
    def __init__(self, active=(), broken_nginx=False):
        self.calls = []
        self.active_units = set(active)
        self.broken_nginx = broken_nginx
        self.uncertain = False

    def uncertain_write(self):
        return self.uncertain

    def held_operations(self):
        return None, None

    def seal_operation_inventory(self, pending):
        self.calls.append(('seal-inventory',))

    def systemctl(self, *args, check=True):
        self.calls.append(('systemctl',) + args)

    def active(self, unit):
        return unit in self.active_units

    def check_backup_space(self):
        pass

    def backup(self, target):
        self.calls.append(('backup', target.name))

    def hold(self, reader=None):
        self.calls.append(('hold',))

    def capture(self, serving, pending=None):
        self.calls.append(('capture', serving.name))

    def resume(self):
        self.calls.append(('resume',))

    def finish_backup(self):
        self.calls.append(('archive',))

    def staged_backups(self):
        return set()

    def recover_backup(self, capture):
        return False

    def discard_backup(self):
        pass

    def recover_entrance(self, local, credentials):
        pass

    def pause_background(self):
        self.paused = [timer for timer in release.SYNC_TIMERS if self.active(timer)]
        for timer in self.paused:
            self.systemctl('stop', timer, check=False)

    def resume_background(self):
        for timer in getattr(self, 'paused', []):
            self.systemctl('start', timer, check=False)

    def nginx_reload(self):
        self.calls.append(('nginx',))
        if self.broken_nginx:
            self.broken_nginx = False
            raise OSError('nginx -t failed')


CONFIG = b'(name = "X", text = embed "/sync-inbound-token"),\n(name = "W", text = embed "/project-writes-enabled")'


def can_symlink():
    with tempfile.TemporaryDirectory() as d:
        try:
            (pathlib.Path(d) / 'link').symlink_to(d)
            return True
        except OSError:
            return False


class ReadinessTest(unittest.TestCase):
    def test_location_of_mcp_archive_and_policy_survive_an_interrupted_switch(self):
        import io
        with tempfile.TemporaryDirectory() as directory:
            path = pathlib.Path(directory)
            policy = {'version': '1.2.3', 'node': '>=24', 'release': {'asset': 'a.tgz', 'sha256': digest(b'archive')},
                      'packageName': 'example', 'npmPublished': False}
            (path / 'mcp-policy.json').write_text(json.dumps({'distribution': policy, 'interfaces': {}}))
            manifest = {'version': '1.2.3', 'requirements': {'node': '>=24'}, 'format': 'analog-canvas-mcp-bootstrap-v1',
                        'distribution': {'downloadUrl': release.PUBLIC_ORIGIN + '/downloads/mcp/a.tgz',
                                         'sha256': digest(b'archive'), 'packageName': 'example', 'npmPublished': False}}
            def opened(url, timeout):
                data = {'http://localhost/api/agent/mcp-manifest.json': json.dumps(manifest).encode(),
                        'http://127.0.0.1:8082/downloads/mcp/interfaces-1.2.3.json': b'{}',
                        'http://127.0.0.1:8082/downloads/mcp/a.tgz': b'archive'}
                response = io.BytesIO(data[url])
                response.status = 200
                return response
            with patch.object(release.urllib.request, 'build_opener', return_value=SimpleNamespace(open=opened)):
                self.assertTrue(release.mcp_ready('http://localhost', path))
                manifest['minimumVersion'] = '9.9.9'
                self.assertFalse(release.mcp_ready('http://localhost', path))
                del manifest['minimumVersion']
                manifest['distribution']['downloadUrl'] = 'https://another.test/downloads/mcp/a.tgz'
                self.assertFalse(release.mcp_ready('http://localhost', path))

    def test_peer_failure_cannot_turn_a_healthy_auth_endpoint_into_writable_readiness(self):
        with tempfile.TemporaryDirectory() as directory:
            credentials = pathlib.Path(directory)
            (credentials / 'sync-inbound-token').write_text('peer')
            (credentials / 'sync-admin-token').write_text('coordinator')
            clock = [0.0]
            def open_request(request, timeout):
                body = (b'{"status":"blocked"}' if request.full_url.endswith('/run') else
                        b'{"origin":"cn","fenced":true}' if request.full_url.endswith('/status') else
                        b'{"ready":true}' if request.full_url.endswith('/__regional/health') else
                        b'{"version":"test"}' if request.full_url.endswith('.json') else
                        b'<div id="root"></div>')
                return nullcontext(SimpleNamespace(status=200, read=lambda size: body))
            with patch.object(release.urllib.request, 'build_opener', return_value=SimpleNamespace(open=open_request)), \
                    patch.object(release.time, 'monotonic', side_effect=lambda: clock[0]), \
                    patch.object(release.time, 'sleep', side_effect=lambda seconds: clock.__setitem__(0, clock[0]+seconds)):
                self.assertFalse(check_readiness('http://localhost', credentials,
                                                attempts=1, delay=.3, require_memory=True))
            self.assertAlmostEqual(clock[0], .3)

    def test_auth_ready_does_not_reopen_writes_before_peer_reconciliation(self):
        with tempfile.TemporaryDirectory() as directory:
            credentials = pathlib.Path(directory)
            (credentials / 'sync-inbound-token').write_text('peer')
            (credentials / 'sync-admin-token').write_text('coordinator')
            clock, coordinated, observed = [0.0], [False], []
            def open_request(request, timeout):
                path = request.full_url.removeprefix('http://localhost')
                observed.append((request.get_method(), path))
                if path == '/api/project-sync/run':
                    self.assertEqual(request.get_header('Authorization'), 'Bearer coordinator')
                    coordinated[0] = True
                    body = b'{"status":"sent"}'
                elif path == '/api/project-sync/status':
                    # A writable, trusted state may still have replication backlog.
                    body = json.dumps({'origin': 'cn', 'fenced': not coordinated[0], 'pending': 7}).encode()
                elif path == '/__regional/health':
                    body = b'{"ready":true}'
                elif path.endswith('.json'):
                    body = b'{"version":"test"}'
                else:
                    body = b'<div id="root"></div>'
                return nullcontext(SimpleNamespace(status=200, read=lambda size: body))
            with patch.object(release.urllib.request, 'build_opener', return_value=SimpleNamespace(open=open_request)), \
                    patch.object(release.time, 'monotonic', side_effect=lambda: clock[0]), \
                    patch.object(release.time, 'sleep', side_effect=lambda seconds: clock.__setitem__(0, clock[0]+seconds)):
                self.assertTrue(check_readiness('http://localhost', credentials,
                                               attempts=1, delay=.5, require_memory=True))
            self.assertIn(('POST', '/api/project-sync/run'), observed)
            self.assertEqual(observed.count(('GET', '/api/project-sync/status')), 2)

    def test_candidate_with_inactive_collector_is_not_ready(self):
        with tempfile.TemporaryDirectory() as directory:
            credentials = pathlib.Path(directory)
            (credentials / 'sync-inbound-token').write_text('peer')
            clock = [0.0]
            def open_request(request, timeout):
                body = (b'<div id="root"></div>' if request.full_url.endswith('/') else
                        b'{"version":"test"}' if request.full_url.endswith('mcp-manifest.json') else
                        b'{"ready":false}' if request.full_url.endswith('/__regional/health') else
                        b'{"origin":"cn","fenced":false}')
                return nullcontext(SimpleNamespace(status=200, read=lambda size: body))
            with patch.object(release.urllib.request, 'build_opener', return_value=SimpleNamespace(open=open_request)), \
                    patch.object(release.time, 'monotonic', side_effect=lambda: clock[0]), \
                    patch.object(release.time, 'sleep', side_effect=lambda seconds: clock.__setitem__(0, clock[0]+seconds)):
                self.assertFalse(check_readiness('http://localhost', credentials,
                                               attempts=1, delay=.2, require_memory=True))

    def test_accepts_ready_runtime_without_a_fixed_two_second_pause(self):
        with tempfile.TemporaryDirectory() as directory:
            credentials = pathlib.Path(directory)
            (credentials / 'sync-inbound-token').write_text('peer')
            clock, requests = [0.0], []
            def open_request(request, timeout):
                requests.append(clock[0])
                if len(requests) == 1:
                    raise urllib.error.URLError('starting')
                body = (b'<div id="root"></div>' if request.full_url.endswith('/') else
                        b'{"version":"test"}' if request.full_url.endswith('mcp-manifest.json') else
                        b'{"origin":"cn","fenced":false}')
                return nullcontext(SimpleNamespace(status=200, read=lambda size: body))
            with patch.object(release.urllib.request, 'build_opener', return_value=SimpleNamespace(open=open_request)), \
                    patch.object(release.time, 'monotonic', side_effect=lambda: clock[0]), \
                    patch.object(release.time, 'sleep', side_effect=lambda seconds: clock.__setitem__(0, clock[0]+seconds)):
                self.assertTrue(check_readiness('http://localhost', credentials))
            self.assertLess(requests[1], .5)
            self.assertGreater(requests[1], 0)

    def test_final_body_arriving_after_the_budget_is_not_accepted(self):
        with tempfile.TemporaryDirectory() as directory:
            credentials = pathlib.Path(directory)
            (credentials / 'sync-inbound-token').write_text('peer')
            clock = [0.0]
            def open_request(request, timeout):
                def read(size):
                    if request.full_url.endswith('/'):
                        return b'<div id="root"></div>'
                    if request.full_url.endswith('mcp-manifest.json'):
                        return b'{"version":"test"}'
                    clock[0] = 61
                    return b'{"origin":"cn","fenced":false}'
                return nullcontext(SimpleNamespace(status=200, read=read))
            with patch.object(release.urllib.request, 'build_opener', return_value=SimpleNamespace(open=open_request)), \
                    patch.object(release.time, 'monotonic', side_effect=lambda: clock[0]):
                self.assertFalse(check_readiness('http://localhost', credentials))

    def test_slow_failures_count_toward_the_readiness_budget(self):
        with tempfile.TemporaryDirectory() as directory:
            credentials = pathlib.Path(directory)
            (credentials / 'sync-inbound-token').write_text('peer')
            clock = [0.0]
            def open_request(request, timeout):
                clock[0] += timeout
                raise urllib.error.URLError('timeout')
            with patch.object(release.urllib.request, 'build_opener', return_value=SimpleNamespace(open=open_request)), \
                    patch.object(release.time, 'monotonic', side_effect=lambda: clock[0]), \
                    patch.object(release.time, 'sleep', side_effect=lambda seconds: clock.__setitem__(0, clock[0]+seconds)):
                self.assertFalse(check_readiness('http://localhost', credentials))
            self.assertAlmostEqual(clock[0], 60)


@unittest.skipUnless(can_symlink(), 'the release link is a Linux symlink')
class ReleaseTest(unittest.TestCase):
    def operation_reader(self, read=1, write=0):
        old = self.current.resolve()
        declaration = json.dumps({'read': read, 'write': write}).encode()
        path = 'project-create-operation-format.json'
        (old / path).write_bytes(declaration)
        manifest = json.loads((old / 'release.json').read_text())
        manifest['files'][path] = digest(declaration)
        (old / 'release.json').write_text(json.dumps(manifest))

    def test_store_inventory_survives_release_and_prevents_legacy_rollback_without_an_entrance_marker(self):
        self.operation_reader()
        pending = [{'operationVersion': 1, 'count': 3, 'blocked': 0}]
        active = []
        class Host(FakeHost):
            def hold(self, reader=None): self.calls.append(('hold', reader))
            def capture(self, serving, inventory=None): active.extend(inventory)
            def cancel_operation_hold(self): self.calls.append(('cancel',))
        host = Host()
        with patch.object(release._maintenance, 'project_operations', return_value=pending):
            # A store with persistent intent can be rolled back to a read-only
            # compatible reader, but never to a pre-operation runtime.
            refused = release.tick(self.args(0), host, FakeProduction(self.files), now=1000)
            self.assertEqual(refused['status'], 'incompatible-project-operation-format')
            self.assertIn(('cancel',), host.calls)
            self.assertFalse(any(c[:2] == ('systemctl','stop') for c in host.calls))
            self.files['project-create-operation-format.json'] = b'{"read":1,"write":1}'
            allowed = release.tick(self.args(0), host, FakeProduction(self.files), now=1001)
        self.assertEqual(allowed['status'], 'installed')
        self.assertIn(('hold', 1), host.calls)
        self.assertEqual(active, pending)

    def test_writer_cannot_switch_past_its_legacy_rollback_reader(self):
        self.files['project-create-operation-format.json'] = b'{"read":1,"write":1}'
        host = FakeHost()
        result = release.tick(self.args(0), host, FakeProduction(self.files), now=1000)
        self.assertEqual(result['status'], 'incompatible-project-operation-format')
        self.assertNotIn(('hold',), host.calls)
        self.assertEqual(self.current.resolve().name, OLD)

    def test_candidate_bound_to_an_empty_store_rolls_back_before_releasing_waiting_users(self):
        self.operation_reader()
        self.files['project-create-operation-format.json'] = b'{"read":1,"write":1}'
        pending = [{'operationVersion': 1, 'count': 1, 'blocked': 0}]
        released = []
        host = FakeHost()
        def inventory(local, fmt):
            return pending if self.current.resolve().name == OLD else []
        with patch.object(release._maintenance, 'project_operations', side_effect=inventory), \
                patch.object(host, 'resume', side_effect=lambda: released.append(self.current.resolve().name)):
            result = release.tick(self.args(0), host, FakeProduction(self.files), now=1000)
        self.assertEqual(result['status'], 'rolled-back')
        self.assertEqual(released, [OLD])

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        # Resolved, as the release resolves it (macOS links /var to /private/var).
        root = pathlib.Path(self.temp.name).resolve()
        self.releases = root / 'releases'
        self.units = root / 'units'
        self.credentials = root / 'credentials'
        for d in [self.releases, self.units, self.credentials]:
            d.mkdir()
        (self.credentials / 'sync-inbound-token').write_text('peer')
        (self.credentials / 'project-writes-enabled').write_text('false')
        old = self.releases / OLD
        (old / 'assets/assets').mkdir(parents=True)
        (old / 'assets/assets/kept.js').write_bytes(b'kept')
        (old / 'config.capnp').write_bytes(CONFIG)
        (old / 'nginx.conf').write_bytes(b'private site')
        (old / 'release.json').write_text(json.dumps({'commit': OLD, 'files': {
            'assets/assets/kept.js': digest(b'kept'), 'config.capnp': digest(CONFIG)}}))
        (self.units / 'canvas-cn-formal.service').write_text('old')
        (old / '.verified').write_text('')
        self.current = root / 'current'
        self.current.symlink_to(old)
        self.nginx = root / 'nginx.conf'
        release.NGINX_SITE = str(self.nginx)
        self.public_config = root / 'public.json'
        release.PUBLIC_CONFIG = str(self.public_config)
        self.files = {
            'assets/assets/kept.js': b'kept',
            'assets/assets/new.js': b'new',
            'assets/index.html': b'<div id="root"></div>',
            'config.capnp': CONFIG,
            'nginx.conf': b'server {}',
            'nginx-public.conf': b'listen @LISTEN@; host @UPSTREAM_HOST@; filing @FILING_NUMBER@;',
            'canvas-cn-formal.service': b'new',
            'canvas-cn-scheduled.timer': b'timer',
            'canvas-cn-formal-backup.timer': b'backup timer',
            'canvas-cn-resource-sync.timer': b'replication',
        }
        self.smoked = True
        release.smoke = lambda *args, **kwargs: self.smoked
        self.sleep = release.time.sleep
        release.time.sleep = lambda seconds: None

    def tearDown(self):
        release.time.sleep = self.sleep
        self.temp.cleanup()

    def args(self, settle=600):
        return argparse.Namespace(current=str(self.current), releases=str(self.releases),
                                  credentials=str(self.credentials), unit_dir=str(self.units),
                                  state=str(pathlib.Path(self.temp.name) / 'state.json'),
                                  settle_seconds=settle, local='http://127.0.0.1:1',
                                  smoke_attempts=1, keep=10, origin='https://example.test')

    def test_an_available_release_without_overseas_verification_never_installs(self):
        production, host = FakeProduction(self.files), FakeHost()
        del production.served[production.proof_path]
        result = release.tick(self.args(0), host, production, now=1000)
        self.assertEqual(result['status'], 'awaiting-verification')
        self.assertEqual(self.current.resolve().name, OLD)
        self.assertEqual(host.calls, [])

    def test_worker_and_mcp_can_deploy_without_space_for_a_data_backup(self):
        state_version = b'{"version":1}'
        current_files = {
            **self.files, 'worker/index.js': b'old worker', 'state-version.json': state_version,
            'downloads/mcp/old.tgz': b'old download',
        }
        installed = FakeProduction(current_files, OLD)
        (self.current / 'release.json').write_bytes(installed.served[f'/regional-release/{OLD}/release.json'])
        update = {
            **self.files, 'worker/index.js': b'new worker', 'state-version.json': state_version,
            'downloads/mcp/new.tgz': b'new download',
        }
        host = FakeHost()
        with patch.object(host, 'check_backup_space', side_effect=release._maintenance.BackupHeadroom):
            result = release.tick(self.args(0), host, FakeProduction(update), now=1000)
        self.assertEqual((result['status'], self.current.resolve().name), ('installed', NEW))
        self.assertFalse(any(call[0] == 'backup' for call in host.calls))

    def test_state_version_change_requires_space_before_switching(self):
        current_files = {
            **self.files, 'worker/index.js': b'store worker', 'state-version.json': b'{"version":1}',
        }
        installed = FakeProduction(current_files, OLD)
        (self.current / 'release.json').write_bytes(installed.served[f'/regional-release/{OLD}/release.json'])
        update = {**current_files, 'state-version.json': b'{"version":2}'}
        host = FakeHost()
        with patch.object(host, 'check_backup_space', side_effect=release._maintenance.BackupHeadroom):
            result = release.tick(self.args(0), host, FakeProduction(update), now=1000)
        self.assertEqual((result['status'], self.current.resolve().name), ('backup-headroom', OLD))
        self.assertNotIn(('hold',), host.calls)

    def test_code_retention_keeps_a_verified_third_release_during_archive_retry(self):
        older = self.releases / ('c' * 40)
        spare = self.releases / ('d' * 40)
        rejected = self.releases / ('e' * 40)
        for when, path in enumerate((older, spare, rejected), start=100):
            path.mkdir()
            if path != rejected:
                (path / '.verified').touch()
            os.utime(path, (when, when))
        args = self.args(0)
        args.keep = 3
        candidate = {**self.files, 'state-version.json': b'{"version":1}'}
        installed = FakeProduction({**candidate, 'worker/index.js': b'old worker'}, OLD)
        (self.current / 'release.json').write_bytes(installed.served[f'/regional-release/{OLD}/release.json'])
        host = FakeHost()
        with patch.object(host, 'staged_backups', return_value={'example1'}):
            result = release.tick(args, host, FakeProduction(candidate), now=1000)
        self.assertEqual((result['status'], result['archiveCaptures']), ('archive-failed', ['example1']))
        self.assertEqual(self.current.resolve().name, NEW)
        self.assertEqual({path.name for path in self.releases.iterdir()}, {OLD, NEW, spare.name})

    def test_installs_gzip_siblings_of_the_verified_javascript_and_css(self):
        paths = {
            'assets/assets/editor-12345678.js': b'let ready = true;\n' * 128,
            'assets/assets/editor-87654321.css': b'.ready { display: block; }\n' * 128,
        }
        plain = 'assets/assets/plain.css'
        other = 'assets/assets/editor-12345678.js.gz.part'
        files = {**self.files, **paths, plain: b'body { margin: 0; }\n' * 128, other: b'verified asset'}
        result = release.tick(self.args(0), FakeHost(), FakeProduction(files), now=1000)
        self.assertEqual(result['status'], 'installed')
        serving = self.current.resolve()
        for path, expected in paths.items():
            self.assertEqual((serving / path).read_bytes(), expected)
            packed = (serving / (path + '.gz')).read_bytes()
            self.assertEqual(gzip.decompress(packed), expected)
            self.assertLess(len(packed), len(expected))
        self.assertFalse((serving / (plain + '.gz')).exists())
        self.assertEqual((serving / other).read_bytes(), b'verified asset')

    def test_installs_without_gzip_when_its_space_is_needed_for_the_backup(self):
        path = 'assets/assets/editor-12345678.js'
        original = b'let ready = true;\n' * 128
        host = FakeHost()
        observed = []

        def backup(candidate):
            has_gzip = (candidate / (path + '.gz')).is_file()
            observed.append(has_gzip)
            if has_gzip:
                raise release._maintenance.BackupHeadroom('backup-headroom')

        with patch.object(host, 'backup', side_effect=backup):
            result = release.tick(self.args(0), host, FakeProduction({**self.files, path: original}), now=1000)
        self.assertEqual(result['status'], 'installed')
        self.assertEqual(observed, [True, False])
        self.assertEqual((self.current / path).read_bytes(), original)
        self.assertFalse((self.current / (path + '.gz')).exists())

    def test_discards_precompression_when_the_source_changes_before_the_switch(self):
        path = 'assets/assets/editor-12345678.js'
        production = FakeProduction({**self.files, path: b'let ready = true;\n' * 128})
        host = FakeHost()

        def supersede(candidate):
            self.assertTrue((candidate / (path + '.gz')).is_file())
            pointer = json.loads(production.served['/regional-release/current.json'])
            pointer['attempt'] = '123-2'
            production.served['/regional-release/current.json'] = json.dumps(pointer).encode()

        with patch.object(host, 'backup', side_effect=supersede):
            result = release.tick(self.args(0), host, production, now=1000)
        self.assertEqual((result['status'], self.current.resolve().name), ('source-changed', OLD))
        self.assertFalse((self.releases / NEW / (path + '.gz')).exists())

    def test_stability_starts_at_proof_and_a_rerun_cannot_reuse_old_proof(self):
        production, host = FakeProduction(self.files), FakeHost()
        del production.served[production.proof_path]
        args = self.args(120)
        def tick(at):
            result = release.tick(args, host, production, now=at)
            pathlib.Path(args.state).write_text(json.dumps(result))
            return result['status']
        self.assertEqual(tick(1000), 'awaiting-verification')
        production.served[production.proof_path] = production.proof
        self.assertEqual(tick(2000), 'settling')
        pointer = json.loads(production.served['/regional-release/current.json'])
        pointer['attempt'] = '123-2'
        production.served['/regional-release/current.json'] = json.dumps(pointer).encode()
        self.assertEqual(tick(2200), 'awaiting-verification')
        new_path = production.proof_path.replace('/123-1', '/123-2')
        # A wrong receipt body fails too, even at the requested path.
        production.served[new_path] = production.proof
        self.assertEqual(tick(2300), 'awaiting-verification')
        proof = json.loads(production.proof)
        proof['attempt'] = '123-2'
        production.served[new_path] = json.dumps(proof).encode()
        self.assertEqual(tick(2400), 'settling')
        self.assertEqual(tick(2519), 'settling')
        self.assertEqual(host.calls, [])
        self.assertEqual(tick(2520), 'installed')
        self.assertEqual(self.current.resolve().name, NEW)

    def test_source_changed_during_download_does_not_restart_the_site(self):
        production, host = FakeProduction(self.files), FakeHost()
        original = production.get
        reads = 0
        def get(path, limit=0):
            nonlocal reads
            if path == '/regional-release/current.json':
                reads += 1
                if reads > 1:
                    return FakeProduction(self.files, OLD).get(path)
            return original(path, limit)
        production.get = get
        result = release.tick(self.args(0), host, production, now=1000)
        self.assertEqual(result['status'], 'source-changed')
        self.assertEqual(host.calls, [])
        self.assertEqual(self.current.resolve().name, OLD)

    def test_reports_only_space_needed_even_while_the_host_sampler_cannot_read_data(self):
        args = self.args(0)
        data = self.releases.parent / 'budget-fixture'
        data.mkdir()
        (data / 'state').mkdir()
        snapshot = release.Snapshot(data, data)
        def run(at):
            with patch('sys.argv', ['release', '--state', args.state]), \
                    patch.object(release, 'tick', return_value={'health': 'ok', 'status': 'current'}), \
                    patch.object(release, 'Snapshot', return_value=snapshot), \
                    patch.object(release.time, 'time', return_value=at):
                self.assertEqual(release.main(), 0)
            return json.loads(pathlib.Path(args.state).read_text())['backupBudget']
        initial = run(1000)
        self.assertEqual(set(initial), {'requiredBytes', 'measuredAt'})
        (data / 'state' / 'new').write_bytes(bytes(100000))
        self.assertEqual(run(1100), initial)
        self.assertGreaterEqual(run(1900)['requiredBytes'], initial['requiredBytes'] + 225000)

    def test_observed_rollback_resets_stability_in_the_persisted_runner(self):
        production = FakeProduction(self.files)
        pointer = production.served['/regional-release/current.json']
        args = self.args(120)
        argv = ['release', '--current', args.current, '--releases', args.releases,
                '--credentials', args.credentials, '--unit-dir', args.unit_dir,
                '--state', args.state, '--settle-seconds', '120']
        def run(at):
            with patch('sys.argv', argv), patch.object(release, 'Fetcher', return_value=production), \
                    patch.object(release.time, 'time', return_value=at), \
                    patch.object(release, 'Host', return_value=FakeHost()):
                release.main()
            return json.loads(pathlib.Path(args.state).read_text())
        self.assertEqual(run(1000)['status'], 'settling')
        production.served['/regional-release/current.json'] = FakeProduction(self.files, OLD).served['/regional-release/current.json']
        self.assertEqual(run(1060)['status'], 'current')
        production.served['/regional-release/current.json'] = pointer
        self.assertEqual(run(1120)['status'], 'settling')
        self.assertEqual(run(1121)['pending']['firstSeen'], 1120)

    def test_final_probe_failure_retries_without_install_or_permanent_refusal(self):
        production, host = FakeProduction(self.files), FakeHost()
        original = production.get
        reads = 0
        def get(path, limit=0):
            nonlocal reads
            if path == '/regional-release/current.json':
                reads += 1
                if reads == 3:
                    raise urllib.error.HTTPError('https://example.test', 503, 'unavailable', {}, None)
            return original(path, limit)
        production.get = get
        with self.assertRaises(urllib.error.HTTPError):
            release.tick(self.args(0), host, production, now=1000)
        self.assertEqual(self.current.resolve().name, OLD)
        self.assertNotIn(('systemctl', 'restart', 'canvas-cn-formal.service'), host.calls)
        self.assertEqual(release.tick(self.args(0), host, production, now=1100)['status'], 'installed')

    def test_withdrawn_overseas_receipt_after_live_seed_leaves_sync_running(self):
        production, host = FakeProduction(self.files), FakeHost({'canvas-cn-project-sync.timer'})
        host.backup = lambda target: production.served.pop(production.proof_path)
        result = release.tick(self.args(0), host, production, now=1000)
        self.assertEqual(result['status'], 'source-changed')
        self.assertNotIn(('systemctl', 'stop', 'canvas-cn-project-sync.timer'), host.calls)
        self.assertNotIn(('hold',), host.calls)

    def test_waits_for_production_to_settle_then_installs_changed_files(self):
        production, host = FakeProduction(self.files), FakeHost({'canvas-cn-project-sync.timer'})
        first = release.tick(self.args(), host, production, now=1000)
        self.assertEqual(first['status'], 'settling')
        self.assertEqual(host.calls, [])
        state = {'pending': first['pending']}
        pathlib.Path(self.args().state).write_text(json.dumps(state))
        result = release.tick(self.args(), host, production, now=1700)
        self.assertEqual(result['status'], 'installed')
        self.assertEqual(self.current.resolve().name, NEW)
        self.assertNotIn('/assets/kept.js', production.requests)
        self.assertIn('/assets/new.js', production.requests)
        self.assertEqual((self.units / 'canvas-cn-formal.service').read_text(), 'new')
        self.assertEqual(self.nginx.read_bytes(), b'server {}')
        self.assertIn(('systemctl', 'enable', '--now', 'canvas-cn-scheduled.timer'), host.calls)
        self.assertIn(('systemctl', 'enable', '--now', 'canvas-cn-formal-backup.timer'), host.calls)
        self.assertNotIn(('systemctl', 'enable', '--now', 'canvas-cn-resource-sync.timer'), host.calls)
        # Only the replication timer that was running is paused and restarted.
        pause = host.calls.index(('systemctl', 'stop', 'canvas-cn-project-sync.timer'))
        self.assertLess(host.calls.index(('backup', NEW)), pause)
        self.assertLess(pause, host.calls.index(('hold',)))
        self.assertIn(('systemctl', 'start', 'canvas-cn-project-sync.timer'), host.calls)
        self.assertLess(host.calls.index(('systemctl', 'start', 'canvas-cn-project-sync.timer')),
                        host.calls.index(('archive',)))
        self.assertNotIn(('systemctl', 'start', 'canvas-cn-resource-sync.timer'), host.calls)
        lifecycle = [call for call in host.calls if call[0] in ('hold', 'capture', 'resume', 'archive') or
                     (call[0] == 'systemctl' and call[-1] == 'canvas-cn-formal.service')]
        self.assertEqual(lifecycle, [('hold',), ('systemctl', 'stop', 'canvas-cn-formal.service'),
                                    ('capture', OLD), ('systemctl', 'start', 'canvas-cn-formal.service'),
                                    ('resume',), ('archive',)])
        again = release.tick(self.args(), host, production, now=1800)
        self.assertEqual(again['status'], 'current')

    def test_incompatible_project_writer_or_reader_never_holds_the_entrance(self):
        (self.current / 'project-format.json').write_text('{"read":88,"write":87}')
        for candidate in ['{"read":89,"write":89}', '{"read":87,"write":87}', None]:
            with self.subTest(candidate=candidate):
                files = dict(self.files)
                if candidate:
                    files['project-format.json'] = candidate.encode()
                host = FakeHost()
                result = release.tick(self.args(0), host, FakeProduction(files), now=1000)
                self.assertEqual(result['status'], 'incompatible-project-format')
                self.assertEqual(self.current.resolve().name, OLD)
                self.assertNotIn(('hold',), host.calls)

    def test_reads_only_the_small_pointer_while_current(self):
        production = FakeProduction(self.files, commit=OLD)
        result = release.tick(self.args(0), FakeHost(), production, now=1000)
        self.assertEqual(result['status'], 'current')
        self.assertEqual(production.requests, ['/regional-release/current.json'])

    def test_updates_the_existing_host_monitor_without_enabling_a_second_timer(self):
        (self.units / 'canvas-ops-monitor.service').write_bytes(b'legacy monitor')
        self.files['host_monitor.py'] = b'monitor'
        self.files['observations.py'] = b'observations'
        self.files['canvas-ops-monitor.service'] = b'ExecStart=/usr/bin/python3 "@RELEASE@/host_monitor.py"'
        self.files['canvas-ops-monitor.timer'] = b'existing schedule'
        host = FakeHost({'canvas-ops-monitor.timer'})
        result = release.tick(self.args(0), host, FakeProduction(self.files), now=1000)
        self.assertEqual(result['status'], 'installed')
        self.assertEqual((self.units / 'canvas-ops-monitor.service').read_text(),
                         f'ExecStart=/usr/bin/python3 "{self.releases.parent / "monitor-releases" / NEW}/host_monitor.py"')
        self.assertEqual((self.units / 'canvas-ops-monitor.timer').read_bytes(), b'existing schedule')
        self.assertNotIn(('systemctl', 'enable', '--now', 'canvas-ops-monitor.timer'), host.calls)
        self.assertNotIn(('systemctl', 'restart', 'canvas-ops-monitor.service'), host.calls)

    def test_failed_release_restores_the_previous_monitor_unit(self):
        unit = self.units / 'canvas-ops-monitor.service'
        unit.write_bytes(b'legacy monitor')
        self.files['host_monitor.py'] = b'monitor'
        self.files['observations.py'] = b'observations'
        self.files['canvas-ops-monitor.service'] = b'candidate monitor'
        self.files['canvas-ops-monitor.timer'] = b'candidate timer'
        result = release.tick(self.args(0), FakeHost(broken_nginx=True),
                              FakeProduction(self.files), now=1000)
        self.assertEqual(result['status'], 'rolled-back')
        self.assertEqual((result['failureStage'], result['failureClass']), ('nginx', 'io'))
        self.assertNotIn('nginx -t failed', json.dumps(result))
        self.assertEqual(unit.read_bytes(), b'legacy monitor')
        self.assertFalse((self.units / 'canvas-ops-monitor.timer').exists())

    def test_older_release_retains_the_pinned_monitor_source_when_pruning(self):
        pinned = self.releases.parent / 'monitor-releases' / ('c' * 40)
        pinned.mkdir(parents=True)
        (pinned / 'host_monitor.py').write_text('monitor')
        unit = self.units / 'canvas-ops-monitor.service'
        unit.write_text(f'ExecStart=/usr/bin/python3 "{pinned}/host_monitor.py"')
        args = self.args(0)
        args.keep = 0
        result = release.tick(args, FakeHost(), FakeProduction(self.files), now=1000)
        self.assertEqual(result['status'], 'installed')
        # This is also the pre-monitor installer's pruning algorithm.
        release.prune(self.releases, keep={self.current.resolve()}, count=0)
        self.assertTrue((pinned / 'host_monitor.py').is_file())
        self.assertIn(str(pinned), unit.read_text())

    def test_keeps_the_staged_tls_listener_and_filing_number_across_releases(self):
        self.public_config.write_text(json.dumps({'mode': 'stage', 'filingNumber': '京ICP备12345678号-1'}))
        result = release.tick(self.args(0), FakeHost(), FakeProduction(self.files), now=1000)
        self.assertEqual(result['status'], 'installed')
        site = self.nginx.read_text(encoding='utf-8')
        self.assertIn('listen 127.0.0.1:8443 ssl;', site)
        self.assertIn('filing 京ICP备12345678号-1;', site)

    def test_follows_a_rollback_to_before_the_public_template(self):
        self.public_config.write_text(json.dumps({'mode': 'stage', 'filingNumber': ''}))
        old_files = {path: data for path, data in self.files.items() if path != 'nginx-public.conf'}
        result = release.tick(self.args(0), FakeHost(), FakeProduction(old_files), now=1000)
        self.assertEqual(result['status'], 'installed')
        self.assertEqual(self.nginx.read_bytes(), b'server {}')
        self.assertTrue(self.public_config.exists())

    def test_public_mode_requires_a_filing_number_before_changing_nginx(self):
        self.nginx.write_text('private site')
        host = FakeHost()
        with self.assertRaises(ValueError):
            release.configure_public(self.current.resolve(), 'open', '', self.credentials, host)
        self.assertEqual(self.nginx.read_text(), 'private site')
        self.assertFalse(self.public_config.exists())
        self.assertEqual(host.calls, [])

    @unittest.skipIf(os.name == 'nt', 'systemd and POSIX permissions')
    def test_activated_release_is_readable_under_the_service_umask(self):
        mask = os.umask(0o077)
        try:
            result = release.tick(self.args(0), FakeHost(), FakeProduction(self.files), now=1000)
        finally:
            os.umask(mask)
        self.assertEqual(result['status'], 'installed')
        target = self.current.resolve()
        self.assertEqual(target.stat().st_mode & 0o777, 0o755)
        self.assertEqual((target / 'assets').stat().st_mode & 0o777, 0o755)
        self.assertEqual((target / 'assets/index.html').stat().st_mode & 0o777, 0o644)

    def test_refuses_a_symlink_left_in_the_download_tree(self):
        partial = self.releases / 'incoming.partial'
        partial.mkdir()
        (partial / 'outside').symlink_to(self.credentials, target_is_directory=True)
        with self.assertRaises(release.ReleaseError):
            release.tick(self.args(0), FakeHost(), FakeProduction(self.files), now=1000)
        self.assertEqual(self.current.resolve().name, OLD)

    def test_rolls_back_a_failure_after_the_switch_began(self):
        (self.units / 'canvas-cn-formal.service.d').mkdir()
        self.nginx.write_bytes(b'old site')
        host = FakeHost(broken_nginx=True)
        result = release.tick(self.args(0), host, FakeProduction(self.files), now=1000)
        self.assertEqual(result['status'], 'rolled-back')
        self.assertEqual(self.current.resolve().name, OLD)
        self.assertEqual(self.nginx.read_bytes(), b'old site')
        self.assertEqual((self.units / 'canvas-cn-formal.service').read_text(), 'old')
        self.assertIn(('systemctl', 'restart', 'canvas-cn-formal.service'), host.calls)

    def test_recovery_keeps_ingress_held_until_the_restored_mcp_download_works(self):
        args = self.args(0)
        old = self.current.resolve()
        host = FakeHost()
        with patch.object(release, 'mcp_ready', return_value=False):
            result = release.tick(args, host, FakeProduction(self.files), now=1000)
        self.assertEqual(result['reason'], 'release-failed')
        self.assertNotIn(('resume',), host.calls)
        self.assertEqual(self.current.resolve(), old)
        # A subsequent tick can encounter the old VERIFIED marker even if
        # the installer stopped immediately after restoring the symlink.
        actual = release.Host(current_release=self.current, local=args.local)
        with patch.object(pathlib.Path, 'is_socket', return_value=True), \
                patch.object(release, 'entrance', return_value={'holding': True}), \
                patch.object(actual, 'active', return_value=True), \
                patch.object(actual, 'resume') as resume, \
                patch.object(actual, 'resume_background'), \
                patch.object(release, 'mcp_ready', side_effect=[False, True]):
            with self.assertRaises(release.ReleaseError):
                release.tick(args, actual, FakeProduction(self.files), now=1001)
            resume.assert_not_called()
            actual.recover_entrance(args.local, self.credentials)
            resume.assert_called_once()

    def test_interrupted_rollback_checks_the_restored_archive_before_reopening(self):
        args = self.args(0)
        new = self.releases / NEW
        new.mkdir()
        (new / 'release.json').write_text(json.dumps({'commit': NEW, 'files': {}}))
        release.switch(self.current, new)
        pathlib.Path(args.state).write_text(json.dumps({'previous': str(self.releases / OLD)}))
        actual = release.Host(current_release=self.current, local=args.local)
        with patch.object(pathlib.Path, 'is_socket', return_value=True), \
                patch.object(release, 'entrance', return_value={'holding': True}), \
                patch.object(actual, 'active', return_value=True), \
                patch.object(actual, 'systemctl'), patch.object(actual, 'nginx_reload'), \
                patch.object(actual, 'held_operations', return_value=(None, None)), \
                patch.object(actual, 'resume') as resume, patch.object(actual, 'resume_background'), \
                patch.object(release, 'mcp_ready', return_value=False):
            with self.assertRaises(release.ReleaseError):
                release.tick(args, actual, FakeProduction(self.files), now=1000)
            self.assertEqual(self.current.resolve().name, OLD)
            resume.assert_not_called()

    def test_rolls_back_an_unproved_release_left_by_an_interrupted_runner(self):
        new = self.releases / NEW
        new.mkdir()
        (new / 'release.json').write_text(json.dumps({'commit': NEW, 'files': {}}))
        self.current.unlink()
        self.current.symlink_to(new)
        pathlib.Path(self.args().state).write_text(json.dumps({'previous': str(self.releases / OLD)}))
        self.nginx.write_bytes(b'unproved public site')
        self.smoked = False
        result = release.tick(self.args(0), FakeHost(), FakeProduction(self.files), now=1000)
        self.assertEqual(result['status'], 'rolled-back')
        self.assertEqual(self.current.resolve().name, OLD)
        self.assertEqual(self.nginx.read_bytes(), b'private site')

    def test_interrupted_rollback_uses_the_persisted_entrance_floor_when_the_release_journal_lacks_it(self):
        new = self.releases / NEW
        new.mkdir()
        (new / 'release.json').write_text(json.dumps({'commit': NEW, 'files': {}}))
        self.current.unlink()
        self.current.symlink_to(new)
        self.operation_reader()
        pathlib.Path(self.args().state).write_text(json.dumps({'previous': str(self.releases / OLD)}))
        self.smoked = False
        host = FakeHost()
        with patch.object(host, 'held_operations', return_value=(1, None)):
            with self.assertRaisesRegex(release.ReleaseError, 'incompatible-project-operation-format'):
                release.tick(self.args(0), host, FakeProduction(self.files))
        self.assertEqual(self.current.resolve(), new)
        self.assertEqual(host.calls, [])

    def test_records_a_failed_backup_so_the_runtime_is_not_stopped_every_minute(self):
        host = FakeHost()
        host.backup = lambda target: (_ for _ in ()).throw(OSError('disk full'))
        result = release.tick(self.args(0), host, FakeProduction(self.files), now=1000)
        self.assertEqual((result['status'], result['failedCommit']), ('backup-failed', NEW))
        self.assertEqual(self.current.resolve().name, OLD)

    def test_asset_only_release_can_switch_and_verify_without_a_data_snapshot(self):
        host = FakeHost()
        unchanged = {'config.capnp': CONFIG, 'nginx.conf': b'private site',
                     'worker/index.js': b'unchanged writer'}
        old = self.current.resolve()
        (old / 'worker').mkdir()
        (old / 'worker/index.js').write_bytes(unchanged['worker/index.js'])
        manifest = {'schemaVersion': 1, 'commit': OLD, 'files': {
            name: digest(contents) for name, contents in unchanged.items()
        }}
        (old / 'release.json').write_text(json.dumps(manifest))
        production = FakeProduction({**unchanged, 'assets/index.html': b'new editor'})
        with patch.object(release.shutil, 'disk_usage', return_value=SimpleNamespace(free=1024**3)):
            waiting = release.tick(self.args(0), host, production, now=900)
        self.assertEqual((waiting['status'], self.current.resolve().name), ('release-headroom', OLD))
        with patch.object(host, 'check_backup_space', side_effect=release._maintenance.BackupHeadroom('backup-headroom')):
            result = release.tick(self.args(0), host, production, now=1000)
        self.assertEqual((result['status'], self.current.resolve().name), ('installed', NEW))
        self.assertEqual((self.current / 'assets/index.html').read_bytes(), b'new editor')
        self.assertIn(('resume',), host.calls)
        self.assertFalse({'backup', 'capture', 'archive'} & {call[0] for call in host.calls})

    def test_low_backup_space_retries_the_same_release_without_repeated_download_or_handover(self):
        host, production = FakeHost(), FakeProduction(self.files)
        args = self.args(0)
        # Space disappears between assembling the candidate and seeding its backup.
        with patch.object(host, 'backup', side_effect=release._maintenance.BackupHeadroom('backup-headroom')):
            first = release.tick(args, host, production, now=1000)
        self.assertEqual(first['status'], 'backup-headroom')
        pathlib.Path(args.state).write_text(json.dumps(first))
        production.requests.clear()
        with patch.object(host, 'check_backup_space', side_effect=release._maintenance.BackupHeadroom('backup-headroom')):
            waiting = release.tick(args, host, production, now=1060)
        self.assertEqual(waiting['status'], 'backup-headroom')
        manifest = f'/regional-release/{NEW}/release.json'
        self.assertNotIn(manifest, production.requests)
        self.assertEqual(self.current.resolve().name, OLD)
        self.assertEqual(host.calls, [])
        pathlib.Path(args.state).write_text(json.dumps(waiting))
        installed = release.tick(args, host, production, now=1120)
        self.assertEqual((installed['status'], self.current.resolve().name), ('installed', NEW))
        self.assertIn(manifest, production.requests)

    def test_unreadable_backup_directory_quarantines_candidate_before_download(self):
        host = FakeHost()
        with patch.object(host, 'check_backup_space', side_effect=PermissionError()):
            result = release.tick(self.args(0), host, FakeProduction(self.files))
        self.assertEqual((result['status'], result['failedCommit']), ('backup-failed', NEW))
        self.assertEqual(host.calls, [])

    def test_uncertain_writes_report_failure_without_stopping_the_serving_release(self):
        host = FakeHost()
        host.backup = lambda target: (_ for _ in ()).throw(release.ReleaseError('uncertain-write'))
        result = release.tick(self.args(0), host, FakeProduction(self.files), now=1000)
        self.assertEqual((result['health'], result['status']), ('failed', 'uncertain-write'))
        self.assertEqual(self.current.resolve().name, OLD)
        self.assertNotIn(('systemctl', 'stop', 'canvas-cn-formal.service'), host.calls)

    def test_uncertain_write_stays_failed_before_download_or_settling(self):
        host, production = FakeHost(), FakeProduction(self.files)
        host.uncertain = True
        args = self.args(120)
        for at in (1000, 1060, 1180):
            result = release.tick(args, host, production, now=at)
            pathlib.Path(args.state).write_text(json.dumps(result))
            self.assertEqual((result['health'], result['status']), ('failed', 'uncertain-write'))
        self.assertEqual(production.requests, [])
        self.assertEqual(host.calls, [])

    def test_waiting_for_a_new_candidate_does_not_recover_an_open_failure(self):
        args = self.args(120)
        pathlib.Path(args.state).write_text(json.dumps({
            'health': 'failed', 'reason': 'release-failed', 'status': 'uncertain-write'}))
        host, production = FakeHost(), FakeProduction(self.files)
        result = release.tick(args, host, production, now=1000)
        self.assertEqual((result['health'], result['status']), ('failed', 'settling'))
        pathlib.Path(args.state).write_text(json.dumps(result))
        result = release.tick(args, host, production, now=1120)
        self.assertEqual((result['health'], result['status']), ('ok', 'installed'))

    def test_current_version_cannot_hide_an_unfinished_archive(self):
        args = self.args(0)
        pathlib.Path(args.state).write_text(json.dumps({
            'health': 'failed', 'reason': 'release-failed', 'status': 'archive-failed'}))
        host = FakeHost()
        result = release.tick(args, host, FakeProduction(self.files, OLD), now=1000)
        self.assertEqual((result['health'], result['status']), ('failed', 'archive-failed'))
        pathlib.Path(args.state).write_text(json.dumps(result))
        waiting = self.args(120)
        result = release.tick(waiting, host, FakeProduction(self.files), now=1060)
        pathlib.Path(args.state).write_text(json.dumps(result))
        result = release.tick(waiting, host, FakeProduction(self.files, OLD), now=1100)
        self.assertEqual((result['health'], result['status']), ('failed', 'archive-failed'))
        pathlib.Path(args.state).write_text(json.dumps(result))
        result = release.tick(args, host, FakeProduction(self.files), now=1200)
        self.assertEqual((result['health'], result['status']), ('ok', 'installed'))

    def test_current_release_finishes_its_interrupted_archive_without_another_handover(self):
        args, host, production = self.args(0), FakeHost(), FakeProduction(self.files)
        with patch.object(host, 'capture', return_value='example1'), \
                patch.object(host, 'finish_backup', side_effect=OSError('compression interrupted')):
            installed = release.tick(args, host, production, now=1000)
        self.assertEqual((installed['status'], self.current.resolve().name), ('archive-failed', NEW))
        self.assertEqual((installed['failureStage'], installed['failureClass']), ('archive-failed', 'io'))
        pathlib.Path(args.state).write_text(json.dumps(installed))
        host.calls.clear()
        with patch.object(host, 'recover_backup', return_value=True, create=True) as recover:
            result = release.tick(args, host, production, now=1060)
        recover.assert_called_once_with('example1')
        self.assertEqual((result['status'], result['archivePending']), ('current', False))
        self.assertNotIn(('systemctl', 'stop', 'canvas-cn-formal.service'), host.calls)

    def test_restart_and_second_archive_failure_preserve_both_capture_obligations(self):
        args, host = self.args(0), FakeHost()
        with patch.object(host, 'capture', return_value='example1'), \
                patch.object(host, 'finish_backup', side_effect=SystemExit):
            with self.assertRaises(SystemExit):
                release.tick(args, host, FakeProduction(self.files), now=1000)
        state_path = pathlib.Path(args.state)
        self.assertEqual(json.loads(state_path.read_text())['archiveCaptures'], ['example1'])
        newer = FakeProduction(self.files, 'c' * 40)
        with patch.object(host, 'capture', return_value='example2'), \
                patch.object(host, 'finish_backup', side_effect=OSError):
            failed = release.tick(args, host, newer, now=1060)
        self.assertEqual(failed['archiveCaptures'], ['example1', 'example2'])
        state_path.write_text(json.dumps(failed))
        with patch.object(host, 'recover_backup', return_value=True) as recover:
            after = release.tick(args, host, newer, now=1120)
            self.assertEqual((after['status'], after['archiveCaptures']), ('archive-failed', ['example1']))
            state_path.write_text(json.dumps(after))
            final = release.tick(args, host, newer, now=1180)
        self.assertEqual([call.args[0] for call in recover.call_args_list], ['example2', 'example1'])
        self.assertEqual((final['status'], final['archivePending']), ('current', False))

    def test_recovery_at_current_version_requires_a_live_backend(self):
        args = self.args(0)
        pathlib.Path(args.state).write_text(json.dumps({
            'health': 'failed', 'reason': 'transport-or-invalid-status'}))
        self.smoked = False
        result = release.tick(args, FakeHost(), FakeProduction(self.files, OLD), now=1000)
        self.assertEqual(result['health'], 'failed')
        self.smoked = True
        result = release.tick(args, FakeHost(), FakeProduction(self.files, OLD), now=1060)
        self.assertEqual((result['health'], result['status']), ('ok', 'current'))

    def test_interrupted_candidate_cannot_skip_its_collector_check(self):
        serving = self.current.resolve()
        (serving / release.VERIFIED).unlink()
        (serving / 'memory.mjs').write_text('collector')
        # The runtime boundary is healthy except for its missing collector.
        release.smoke = lambda *args, require_memory=False, **kwargs: not require_memory
        with self.assertRaises(release.ReleaseError):
            release.tick(self.args(0), FakeHost(), FakeProduction(self.files, OLD), now=1000)
        self.assertFalse((serving / release.VERIFIED).exists())

    def test_archive_obligation_survives_a_transport_error_in_the_runner(self):
        args = self.args(0)
        pathlib.Path(args.state).write_text(json.dumps({
            'health': 'failed', 'reason': 'release-failed', 'status': 'archive-failed'}))
        argv = ['release', '--current', args.current, '--releases', args.releases,
                '--credentials', args.credentials, '--unit-dir', args.unit_dir,
                '--state', args.state]
        with patch('sys.argv', argv), patch.object(release, 'tick', side_effect=OSError('offline')):
            self.assertEqual(release.main(), 1)
        result = release.tick(args, FakeHost(), FakeProduction(self.files, OLD), now=1000)
        self.assertEqual((result['health'], result['status']), ('failed', 'archive-failed'))

    def test_a_failed_candidate_restores_old_code_before_resuming_held_requests(self):
        host = FakeHost()
        answers = iter([False, True])
        release.smoke = lambda *args, **kwargs: next(answers)
        result = release.tick(self.args(0), host, FakeProduction(self.files), now=1000)
        self.assertEqual(result['status'], 'rolled-back')
        self.assertEqual(self.current.resolve().name, OLD)
        self.assertEqual(host.calls.count(('resume',)), 1)
        self.assertGreater(host.calls.index(('resume',)),
                           host.calls.index(('systemctl', 'restart', 'canvas-cn-formal.service')))

    def test_retries_a_dropped_read_and_keeps_verified_files_between_ticks(self):
        production = FakeProduction(self.files)
        served = production.get
        drops = {'/assets/new.js': 1}

        def flaky(path, limit=0):
            if drops.get(path):
                drops[path] -= 1
                raise TimeoutError('The read operation timed out')
            return served(path, limit)
        production.get = flaky
        # Progress from an interrupted download of an earlier commit is reused.
        partial = self.releases / ('c' * 40 + '.partial')
        (partial / 'assets').mkdir(parents=True)
        (partial / 'assets/index.html').write_bytes(b'<div id="root"></div>')
        result = release.tick(self.args(0), FakeHost(), production, now=1000)
        self.assertEqual(result['status'], 'installed')
        self.assertNotIn(f'/regional-release/{NEW}/root/index.html.bin', production.requests)
        self.assertEqual(drops['/assets/new.js'], 0)
        self.assertFalse(partial.exists())

    def test_keeps_the_serving_release_chunks_for_open_tabs(self):
        old = self.releases / OLD
        (old / 'assets/assets/retired.js').write_bytes(b'retired')
        record = json.loads((old / 'release.json').read_text())
        record['files']['assets/assets/retired.js'] = digest(b'retired')
        (old / 'release.json').write_text(json.dumps(record))
        production = FakeProduction(self.files)
        release.tick(self.args(0), FakeHost(), production, now=1000)
        installed = self.releases / NEW
        self.assertEqual((installed / 'assets/assets/retired.js').read_bytes(), b'retired')
        self.assertNotIn('assets/assets/retired.js', json.loads((installed / 'release.json').read_text())['files'])
        self.assertNotIn('/assets/retired.js', production.requests)

    def test_gives_up_on_a_missing_file_without_retrying(self):
        import urllib.error
        production = FakeProduction(self.files)
        calls = []

        def missing(path, limit=0):
            calls.append(path)
            if path == '/assets/new.js':
                raise urllib.error.HTTPError(path, 404, 'missing', {}, None)
            return production.served[path]
        production.get = missing
        with self.assertRaises(Exception):
            release.tick(self.args(0), FakeHost(), production, now=1000)
        self.assertEqual(calls.count('/assets/new.js'), 1)
        self.assertEqual(self.current.resolve().name, OLD)

    def test_refuses_a_file_whose_bytes_differ_from_the_manifest(self):
        production = FakeProduction(self.files)
        production.served['/assets/new.js'] = b'tampered'
        with self.assertRaises(release.ReleaseError):
            release.tick(self.args(0), FakeHost(), production, now=1000)
        self.assertEqual(self.current.resolve().name, OLD)

    def test_refuses_before_switching_when_a_host_switch_is_missing(self):
        (self.credentials / 'project-writes-enabled').unlink()
        host = FakeHost()
        with self.assertRaises(release.ReleaseError):
            release.tick(self.args(0), host, FakeProduction(self.files), now=1000)
        self.assertEqual(self.current.resolve().name, OLD)
        self.assertEqual(host.calls, [])
        (self.credentials / 'project-writes-enabled').write_text('yes')
        with self.assertRaises(release.ReleaseError):
            release.tick(self.args(0), host, FakeProduction(self.files), now=1000)

    def test_region_requires_the_actual_mcp_archive_before_resuming(self):
        import io
        name = 'analog-canvas-mcp-server-1.2.3.tgz'
        policy = {'version': '1.2.3', 'node': '>=24', 'release': {'asset': name, 'sha256': digest(b'archive')},
                  'packageName': 'example', 'npmPublished': False}
        interfaces = {'agent-api': '3.0'}
        self.files['mcp-policy.json'] = json.dumps({'distribution': policy, 'interfaces': interfaces}).encode()
        manifest = {'version': '1.2.3', 'requirements': {'node': '>=24'}, 'format': 'analog-canvas-mcp-bootstrap-v1',
                    'distribution': {'downloadUrl': release.PUBLIC_ORIGIN + '/downloads/mcp/' + name,
                                     'sha256': digest(b'archive'), 'packageName': 'example', 'npmPublished': False}}
        def opened(url, timeout):
            data = {'/api/agent/mcp-manifest.json': json.dumps(manifest).encode(),
                    '/downloads/mcp/interfaces-1.2.3.json': json.dumps(interfaces).encode(),
                    '/downloads/mcp/' + name: b'wrong'}
            response = io.BytesIO(data[release.urllib.parse.urlsplit(url).path])
            response.status = 200
            return response
        with patch.object(release.urllib.request, 'build_opener', return_value=SimpleNamespace(open=opened)):
            result = release.tick(self.args(0), FakeHost(), FakeProduction(self.files), now=1000)
        self.assertEqual(result['status'], 'rolled-back')
        self.assertEqual(self.current.resolve().name, OLD)

    def test_switches_back_when_the_new_release_fails_its_smoke_test(self):
        self.smoked = False
        result = release.tick(self.args(0), FakeHost(), FakeProduction(self.files), now=1000)
        self.assertEqual(result['status'], 'rolled-back')
        self.assertEqual(result['failedCommit'], NEW)
        self.assertEqual(self.current.resolve().name, OLD)
        self.assertEqual((self.units / 'canvas-cn-formal.service').read_text(), 'old')
        self.assertFalse((self.units / 'canvas-cn-scheduled.timer').exists())
        pathlib.Path(self.args().state).write_text(json.dumps(result))
        refused = release.tick(self.args(0), FakeHost(), FakeProduction(self.files), now=1100)
        self.assertEqual(refused['status'], 'refused')


class HostDrainTest(unittest.TestCase):
    def test_an_uncertain_write_fences_before_copying_data(self):
        with patch.object(pathlib.Path, 'is_socket', return_value=True), \
                patch.object(release, 'entrance', return_value={'uncertain': True}), \
                patch.object(release, 'Snapshot') as snapshot:
            with self.assertRaisesRegex(release.ReleaseError, 'uncertain-write'):
                release.Host().backup(pathlib.Path('/candidate'))
            snapshot.assert_not_called()

    def test_a_new_installer_restores_only_timers_paused_by_the_interrupted_one(self):
        calls = []
        def run(args, **kwargs):
            calls.append(tuple(args))
            if 'is-active' in args:
                return SimpleNamespace(returncode=0 if args[-1] == 'canvas-cn-project-sync.timer' else 3)
            return SimpleNamespace(returncode=0)
        with tempfile.TemporaryDirectory() as directory:
            release.Host(run=run, maintenance_dir=directory).pause_background()
            # New process, no in-memory list from the interrupted installer.
            release.Host(run=run, maintenance_dir=directory).resume_background()
        starts = [call for call in calls if 'start' in call]
        self.assertEqual(starts, [('systemctl', 'start', 'canvas-cn-project-sync.timer')])

    def test_running_oneshot_job_defers_handover(self):
        host = release.Host(run=lambda args, **kwargs: SimpleNamespace(
            returncode=0 if 'show' in args else 3, stdout=b'activating\n'))
        with patch.object(release.time, 'monotonic', side_effect=[0, 91]), \
                patch.object(release, 'entrance') as entrance:
            with self.assertRaisesRegex(release.ReleaseError, 'background-busy'):
                host.hold()
            entrance.assert_not_called()

    def test_background_tick_finishes_before_the_public_entrance_is_held(self):
        busy = True
        def run(args, **kwargs):
            return SimpleNamespace(returncode=0, stdout=b'activating\n' if busy else b'inactive\n')
        def finish_tick(_seconds):
            nonlocal busy
            entrance.assert_not_called()
            busy = False
        with patch.object(release.time, 'monotonic', side_effect=[0, 4]), \
                patch.object(release.time, 'sleep', side_effect=finish_tick), \
                patch.object(release, 'entrance') as entrance:
            release.Host(run=run).hold()
        entrance.assert_called_once_with('hold')


class PublicEncodingTest(unittest.TestCase):
    def test_forwards_encoding_on_gallery_and_analytics_reads(self):
        config = release.nginx_config(pathlib.Path(__file__).parent, {
            'mode': 'open', 'filingNumber': '京ICP备2026077076号-1',
        }).decode('utf-8')
        public = config.split('server_name analog-canvas.tokenzhang.com;', 1)[1]
        variable = re.search(r'proxy_set_header Accept-Encoding (\$\w+);', public)[1]
        rules = config.split(f'map "$request_method:$uri" {variable} {{', 1)[1].split('}', 1)[0]
        self.assertIn('default "";', rules)
        paths = re.findall(r'^\s*~(\S+) \$http_accept_encoding;', rules, re.MULTILINE)
        for route, expected in (
            ('GET:/api/gallery', True), ('GET:/api/gallery/', True),
            ('GET:/api/gallery/tags', True), ('GET:/api/analytics', True),
            ('GET:/api/gallery/example/preview.svg', True),
            ('GET:/analytics', False), ('GET:/api/auth/me', False),
            ('POST:/api/analytics', False), ('GET:/api/analytics-sync/backup', False),
        ):
            with self.subTest(route=route):
                self.assertEqual(any(re.fullmatch(path, route) for path in paths), expected)


class PeerEntranceTest(unittest.TestCase):
    def test_fixed_peer_routes_use_the_canonical_worker_authority(self):
        config = release.nginx_config(pathlib.Path(__file__).parent, {
            'mode': 'open', 'filingNumber': '京ICP备2026077076号-1',
        }).decode('utf-8')
        peer = config.split('server_name canvas-hangzhou-origin.tokenzhang.com;', 1)[1]
        # The fixed service address differs from AUTH_REGIONAL_CLIENT.clientOrigin.
        # Every peer API must reach the Worker's authentication, not invalid-host.
        hosts = re.findall(r'proxy_set_header Host ([^;]+);', peer)
        self.assertEqual(set(hosts), {'analog-canvas.tokenzhang.com'})


if __name__ == '__main__':
    unittest.main()
