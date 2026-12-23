"""Exercise the installed command through its loopback HTTP boundary."""
import argparse
import importlib.util
import json
import pathlib
import subprocess
import sys
import tempfile
import threading
import unittest
import unittest.mock
import urllib.request
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


class SyncTickTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = pathlib.Path(self.temp.name)
        (self.root / 'sync-admin-token').write_text('private-admin-test')
        (self.root / 'sync-inbound-token').write_text('private-peer-test')
        self.pump = {'status': 'caught-up'}
        self.status = dict(origin='cn', sequence=4, acknowledged=4, pending=0,
                           journalBytes=100, oldestPendingAt=None, fenced=False)
        self.redirect = False
        self.requests = []
        self.deliveries = []
        self.pressure = [250]
        owner = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def answer(self, method):
                owner.requests.append((method, self.path, self.headers.get('Authorization')))
                if owner.redirect:
                    self.send_response(302)
                    self.send_header('Location', '/must-not-follow')
                    self.end_headers()
                    return
                self.send_response(200)
                self.end_headers()
                if method == 'POST' and owner.deliveries:
                    owner.pump, owner.status = owner.deliveries.pop(0)
                payload = owner.pump if method == 'POST' else owner.status
                self.wfile.write(json.dumps(payload).encode())

            def do_POST(self):
                self.answer('POST')

            def do_GET(self):
                if self.path == '/__regional/health':
                    owner.requests.append(('probe', self.path, self.headers.get('Authorization')))
                    self.send_response(200)
                    self.send_header('X-Canvas-Foreground-Wait-Ms', str(owner.pressure.pop(0)))
                    self.end_headers()
                    self.wfile.write(b'{"ready":true}')
                    return
                self.answer('GET')

        self.server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()
        self.temp.cleanup()

    def run_tick(self, *options):
        result = subprocess.run([
            sys.executable, str(pathlib.Path(__file__).with_name('sync-tick.py')), *options,
            '--origin', f'http://127.0.0.1:{self.server.server_port}',
            '--credentials', str(self.root), '--state', str(self.root / 'monitor.json'),
        ], capture_output=True, text=True, timeout=10)
        self.assertNotIn('private-admin-test', result.stdout + result.stderr)
        self.assertNotIn('private-peer-test', result.stdout + result.stderr)
        return result

    def test_caught_up_reports_success_and_uses_separate_credentials(self):
        result = self.run_tick()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout)['health'], 'ok')
        self.assertEqual(self.requests, [
            ('POST', '/api/project-sync/run', 'Bearer private-admin-test'),
            ('GET', '/api/project-sync/status', 'Bearer private-peer-test'),
        ])

    def test_busy_pull_reports_the_lease_without_claiming_catch_up(self):
        self.pump = dict(status='retry', direction='pull', stage='pull-in-progress')
        result = self.run_tick()
        report = json.loads(result.stdout)
        self.assertEqual(result.returncode, 1)
        self.assertEqual((report['reason'], report['direction'], report.get('stage')),
                         ('retry', 'pull', 'pull-in-progress'))

    def test_fast_deliveries_catch_up_in_order_and_stop_at_the_first_retry(self):
        self.deliveries = [
            ({'status': 'sent'}, dict(self.status, pending=2, acknowledged=2)),
            ({'status': 'sent'}, dict(self.status, pending=1, acknowledged=3)),
            ({'status': 'retry', 'stage': 'peer-receipt'}, dict(self.status, pending=1, acknowledged=3)),
            ({'status': 'sent'}, self.status),
            ({'status': 'caught-up'}, self.status),
        ]
        result = self.run_tick()
        report = json.loads(result.stdout)
        self.assertEqual((report['reason'], report['stage'], report['acknowledged']),
                         ('retry', 'peer-receipt', 3))
        self.assertEqual(len(self.deliveries), 2)
        result = self.run_tick()
        report = json.loads(result.stdout)
        self.assertEqual((report['status'], report['pending'], report['acknowledged']),
                         ('caught-up', 0, 4))

    def test_pressure_yields_after_one_delivery_without_faking_catch_up(self):
        self.deliveries = [
            ({'status': 'sent'}, dict(self.status, pending=1, acknowledged=3)),
            ({'status': 'sent'}, self.status),
        ]
        result = self.run_tick('--entrance-port', str(self.server.server_port))
        self.assertEqual(self.requests[-1], ('probe', '/__regional/health', None))
        self.assertEqual(len(self.deliveries), 1)
        report = json.loads(result.stdout)
        self.assertEqual((report['status'], report['pending'], report['acknowledged']), ('sent', 1, 3))

    def test_rising_pressure_stops_a_burst_before_the_next_exchange(self):
        self.pressure = [0, 50]
        self.deliveries = [
            ({'status': 'sent'}, dict(self.status, pending=2, acknowledged=2)),
            ({'status': 'sent'}, dict(self.status, pending=1, acknowledged=3)),
            ({'status': 'sent'}, self.status),
        ]
        report = json.loads(self.run_tick('--entrance-port', str(self.server.server_port)).stdout)
        self.assertEqual((report['status'], report['pending'], report['acknowledged']), ('sent', 1, 3))
        self.assertEqual(len(self.deliveries), 1)

    def test_one_pump_may_use_its_whole_pull_and_push_budget(self):
        directory = pathlib.Path(__file__).parent
        spec = importlib.util.spec_from_file_location('sync_tick', directory / 'sync-tick.py')
        tick = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(tick)
        waits = {}
        send = urllib.request.OpenerDirector.open

        def timed(opener, request, data=None, timeout=None):
            waits[request.full_url.rsplit('/', 1)[1]] = timeout
            return send(opener, request, data, timeout)

        with unittest.mock.patch.object(urllib.request.OpenerDirector, 'open', timed):
            tick.run(argparse.Namespace(origin=f'http://127.0.0.1:{self.server.server_port}',
                                        credentials=str(self.root), state=str(self.root / 'monitor.json'),
                                        max_journal_bytes=1024**3, max_lag_seconds=120))
        # worker/project-sync.ts: a 120 s pull, then a 10 s status and a 120 s push.
        self.assertGreater(waits['run'], 250)
        unit = (directory / 'canvas-cn-project-sync.service').read_text()
        limit = int(unit.split('TimeoutStartSec=')[1].split()[0])
        self.assertGreater(limit, sum(waits.values()))

    def test_http_success_with_retry_is_a_failed_tick(self):
        self.pump = {'status': 'retry', 'stage': 'peer-pull', 'direction': 'pull', 'httpStatus': 503}
        self.status['received'] = {'sequence': 7}
        result = self.run_tick()
        report = json.loads(result.stdout)
        self.assertEqual((report['direction'], report['stage'], report['httpStatus'],
                          report['received'], report['acknowledged']), ('pull', 'peer-pull', 503, 7, 4))
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(json.loads(result.stdout)['reason'], 'retry')

    def test_blocked_and_disabled_are_failures(self):
        for state in ['blocked', 'disabled']:
            self.pump = {'status': state}
            with self.subTest(state=state):
                self.assertNotEqual(self.run_tick().returncode, 0)

    def test_old_outbound_work_is_not_healthy_progress(self):
        self.pump = {'status': 'sent'}
        self.status.update(pending=1, oldestPendingAt=(datetime.now(timezone.utc) - timedelta(minutes=5)).isoformat())
        result = self.run_tick()
        self.assertEqual(json.loads(result.stdout)['reason'], 'replication-lag')
        self.assertNotEqual(result.returncode, 0)

    def test_room_warning_does_not_turn_completed_replication_into_failure(self):
        self.status.update(journalBytes=810, journalLimitBytes=1000)
        self.pump['peerJournal'] = {'used': 910, 'limit': 1000}
        tick = self.run_tick()
        self.assertEqual(tick.returncode, 0, tick.stderr)
        data = json.loads(tick.stdout)
        self.assertEqual((data['health'], data['reason']), ('ok', None))
        self.assertEqual(data['journal'], {'cn': {'used': 810, 'limit': 1000},
                                           'overseas': {'used': 910, 'limit': 1000}})

    def test_full_journal_does_not_mask_retry_or_fence(self):
        self.pump = {'status': 'retry'}
        for extra, reason in [({'journalBytes': 1024**3}, 'retry'), ({'fenced': True}, 'write-fenced')]:
            self.status.update(journalBytes=100, fenced=False)
            self.status.update(extra)
            with self.subTest(reason=reason):
                result = self.run_tick()
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(json.loads(result.stdout)['reason'], reason)

    def test_missing_status_fields_fail_closed(self):
        self.status = {'origin': 'cn'}
        self.assertNotEqual(self.run_tick().returncode, 0)

    def test_redirect_is_not_followed(self):
        self.redirect = True
        self.assertNotEqual(self.run_tick().returncode, 0)
        self.assertEqual(len(self.requests), 1)
        self.assertEqual(json.loads((self.root / 'monitor.json').read_text())['health'], 'failed')

    def test_transport_failure_preserves_last_catch_up_time(self):
        previous = (datetime.now(timezone.utc) - timedelta(seconds=30)).timestamp()
        (self.root / 'monitor.json').write_text(json.dumps({'lastCaughtUpAt': previous}))
        self.redirect = True
        self.assertNotEqual(self.run_tick().returncode, 0)
        self.assertEqual(json.loads((self.root / 'monitor.json').read_text())['lastCaughtUpAt'], previous)

    def test_legacy_zero_checkpoint_does_not_report_epoch_lag(self):
        (self.root / 'monitor.json').write_text(json.dumps({'lastCaughtUpAt': 0}))
        self.pump = {'status': 'sent'}
        result = self.run_tick()
        self.assertEqual(result.returncode, 0)
        self.assertLess(json.loads(result.stdout)['lagSeconds'], 5)

    def test_prolonged_inbound_progress_raises_lag(self):
        self.pump = {'status': 'sent'}
        old = (datetime.now(timezone.utc) - timedelta(minutes=5)).timestamp()
        (self.root / 'monitor.json').write_text(json.dumps({'lastCaughtUpAt': old}))
        result = self.run_tick()
        self.assertEqual(json.loads(result.stdout)['reason'], 'replication-lag')
        self.assertNotEqual(result.returncode, 0)


if __name__ == '__main__':
    unittest.main()
