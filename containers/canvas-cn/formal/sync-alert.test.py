"""Alert command acceptance at the external mail HTTP boundary."""
import json
import pathlib
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


class AlertTest(unittest.TestCase):
    def test_maintenance_waits_for_cloud_then_alerts_once_and_confirms_recovery(self):
        def tick(elapsed, status, duration):
            self.now += elapsed
            (self.root / 'maintenance.json').write_text(json.dumps(dict(
                observedAt=self.now, status=status, since=self.now - duration, secret='never-in-mail')))
            (self.root / 'monitor.json').write_text(json.dumps(dict(health='ok', lastAttemptAt=self.now,
                journal={name: dict(used=40, limit=100) for name in ('cn', 'overseas')})))
            result = self.tick()
            self.assertEqual(result.returncode, 0, result.stderr)
        tick(0, 'waiting-cloud-coverage', 3600)
        self.assertFalse(self.calls)
        tick(7201, 'waiting-cloud-coverage', 10801)
        tick(300, 'failed', 11101)
        tick(60, 'more', 11161)
        self.assertEqual(len(self.calls), 1)
        self.assertIn('waiting-cloud-coverage', self.calls[0][1]['text'])
        self.assertNotIn('never-in-mail', self.calls[0][1]['text'])
        tick(60, 'complete', 0)
        tick(601, 'complete', 601)
        self.assertEqual([x[1]['subject'] for x in self.calls],
                         ['[Canvas] Project Journal WARNING', '[Canvas] Project Journal RECOVERED'])

    def test_uncertain_batch_escalates_an_existing_capacity_incident_only_once(self):
        for status in ['complete', 'unconfirmed', 'unconfirmed']:
            (self.root / 'maintenance.json').write_text(json.dumps(
                dict(observedAt=self.now, status=status, since=self.now)))
            (self.root / 'monitor.json').write_text(json.dumps(
                dict(health='ok', journal=dict(cn=dict(used=96, limit=100)), lastAttemptAt=self.now)))
            self.assertEqual(self.tick().returncode, 0)
        self.assertEqual(len(self.calls), 2)
        self.assertIn('unconfirmed', self.calls[1][1]['text'])

    def test_unconfirmed_maintenance_stops_silence_even_without_a_peer_sample(self):
        self.health('ok')
        (self.root / 'maintenance.json').write_text(json.dumps(
            dict(observedAt=self.now, status='unconfirmed', since=self.now)))
        self.assertEqual(self.tick().returncode, 0)
        self.assertIn('Journal CRITICAL', self.calls[0][1]['subject'])

    def test_capacity_has_its_own_incident_and_cannot_hide_a_sync_failure(self):
        def sample(overseas, reason=None):
            report = dict(health='failed' if reason else 'ok', reason=reason,
                          journal={'cn': {'used': 88, 'limit': 100}}, lastAttemptAt=self.now)
            if overseas is not None:
                report['journal']['overseas'] = dict(used=overseas, limit=100)
            (self.root / 'monitor.json').write_text(json.dumps(report))
            self.assertEqual(self.tick().returncode, 0)
            self.now += 60

        sample(81)
        self.assertIn('Journal WARNING', self.calls[0][1]['subject'])
        self.assertIn('overseas', self.calls[0][1]['text'])
        sample(88)
        sample(88, 'blocked')
        self.assertIn('sync FAILURE', self.calls[1][1]['subject'])
        sample(95, 'blocked')
        sample(96, 'blocked')
        self.assertIn('Journal CRITICAL', self.calls[2][1]['subject'])
        sample(None, 'blocked')
        self.assertEqual(len(self.calls), 3)

    def test_capacity_recovery_needs_fresh_samples_of_both_peers(self):
        path = self.root / 'monitor.json'
        state = self.root / 'delivery.json'
        state.write_text(json.dumps({'acceptedCondition': 'journal-capacity'}))
        for seconds, used in [(0, 81), (1, 72), (599, None), (2, 72), (600, 72)]:
            self.now += seconds
            journal = {'cn': {'used': 61, 'limit': 100}}
            if used:
                journal['overseas'] = {'used': used, 'limit': 100}
            path.write_text(json.dumps(dict(health='ok', journal=journal, lastAttemptAt=self.now)))
            self.assertEqual(self.tick().returncode, 0)
        self.assertEqual([item[1]['subject'] for item in self.calls],
                         ['[Canvas] Project Journal RECOVERED'])

    def test_capacity_incident_survives_upgrade_during_incomplete_observation(self):
        (self.root / 'delivery.json').write_text(json.dumps(dict(acceptedCondition='journal-capacity')))
        for elapsed, remote in [(0, None), (601, 60), (599, 60), (1, 60)]:
            self.now += elapsed
            journal = {'cn': dict(used=60, limit=100)}
            if remote:
                journal['overseas'] = dict(used=remote, limit=100)
            (self.root / 'monitor.json').write_text(json.dumps(dict(
                health='ok', journal=journal, lastAttemptAt=self.now)))
            self.assertEqual(self.tick().returncode, 0)
            self.assertEqual(len(self.calls), int(elapsed == 1))
        self.assertIn('Journal RECOVERED', self.calls[0][1]['subject'])

    def test_ambiguous_project_mail_does_not_block_critical_journal_mail(self):
        (self.root / 'delivery.json').write_text(json.dumps(dict(
            pending=dict(condition='blocked', createdAt=self.now - 86400))))
        (self.root / 'monitor.json').write_text(json.dumps(dict(
            health='ok', journal=dict(cn=dict(used=95, limit=100)), lastAttemptAt=self.now)))
        self.assertNotEqual(self.tick().returncode, 0)
        self.assertEqual([item[1]['subject'] for item in self.calls], ['[Canvas] Project Journal CRITICAL'])

    def test_disk_retry_names_the_stage_without_paths(self):
        for _ in range(2):
            (self.root / 'monitor.json').write_text(json.dumps({
                'health': 'failed', 'reason': 'retry', 'lastAttemptAt': self.now,
                'failureStage': 'release-headroom', 'failureClass': 'retry',
                'path': 'private-path'}))
            self.tick(scope='Release')
            self.now += 120
        self.assertIn('release-headroom / retry', self.calls[0][1]['text'])
        self.assertNotIn('private-path', self.calls[0][1]['text'])

    def test_stale_observation_is_not_a_stalled_queue_and_a_refusal_escalates(self):
        def publication(status, reason):
            self.publication(5, cn_status=status)
            path = self.root / 'monitor.json'
            data = json.loads(path.read_text())
            data['streams']['image2net']['directions']['cn']['reason'] = reason
            if status == 'blocked':
                data['reason'] = 'blocked'
            path.write_text(json.dumps(data))
            self.assertEqual(self.tick(scope='Publication').returncode, 0)

        publication('pending', 'stale-observation')
        self.now += 120
        publication('pending', 'stale-observation')
        self.assertEqual(self.calls, [])
        self.now += 180
        publication('pending', 'stale-observation')
        self.assertEqual(len(self.calls), 1)
        self.assertIn('WARNING', self.calls[0][1]['subject'])
        self.assertIn('stale-observation', self.calls[0][1]['text'])
        publication('blocked', 'resource-schema-newer')
        self.assertIn('FAILURE', self.calls[1][1]['subject'])
        self.assertIn('reader-incompatible', self.calls[1][1]['text'])
        publication('blocked', 'resource-version-unsupported')
        self.assertEqual(len(self.calls), 2)

    def test_other_progress_does_not_restart_warning_or_double_page_a_stall(self):
        start = self.now
        for age, cursor, status in [(0, 1, 'sent'), (150, 2, 'caught-up'), (300, 3, 'sent'),
                                    (600, 3, 'sent'), (720, 3, 'sent'), (750, 3, 'blocked')]:
            self.now = start + age
            self.publication(5, cursor, status, 'pending')
            path = self.root / 'monitor.json'
            data = json.loads(path.read_text())
            data['streams']['image2net']['directions']['cn']['reason'] = 'stale-observation'
            if status == 'blocked':
                data['reason'] = 'blocked'
            path.write_text(json.dumps(data))
            self.assertEqual(self.tick(scope='Publication').returncode, 0)
            if age == 300:
                self.assertEqual(len(self.calls), 1)
                self.assertIn('WARNING', self.calls[0][1]['subject'])
            if age == 720:
                self.assertIn('FAILURE', self.calls[1][1]['subject'])
        self.assertEqual(len(self.calls), 2)

    def test_retry_then_briefly_stale_does_not_page_or_send_recovery(self):
        self.publication(5, cn_status='retry')
        self.tick(scope='Publication')
        self.now += 90
        self.publication(5, cn_status='pending')
        path = self.root / 'monitor.json'
        data = json.loads(path.read_text())
        data['streams']['image2net']['directions']['cn']['reason'] = 'stale-observation'
        for _ in range(2):
            data['lastAttemptAt'] = self.now
            path.write_text(json.dumps(data))
            self.tick(scope='Publication')
            self.now += 90
        self.health('ok')
        self.tick(scope='Publication')
        self.now += 600
        self.health('ok')
        self.tick(scope='Publication')
        self.assertEqual(self.calls, [])

    def test_previous_failure_carried_through_settling_is_neither_new_nor_recovered(self):
        def report(status):
            (self.root / 'monitor.json').write_text(json.dumps({
                'lastAttemptAt': self.now, 'health': 'failed', 'reason': 'release-rolled-back',
                'status': status, 'failureStage': 'nginx', 'failureClass': 'io'}))
            self.assertEqual(self.tick(scope='Release').returncode, 0)

        report('settling')
        self.assertEqual(self.calls, [])
        report('rolled-back')
        self.assertIn('nginx / io', self.calls[0][1]['text'])
        self.now += 30
        self.health('ok')
        self.tick(scope='Release')
        self.now += 600
        report('awaiting-verification')
        self.health('ok')
        self.tick(scope='Release')
        self.assertEqual(len(self.calls), 1)

    def test_completed_slow_observation_is_fresh_but_a_stopped_reporter_still_alerts(self):
        (self.root / 'monitor.json').write_text(json.dumps({
            'health': 'ok', 'lastAttemptAt': self.now - 140,
            'lastObservedAt': self.now - 70}))
        self.assertEqual(json.loads(self.tick(scope='Publication').stdout)['result'], 'healthy')
        self.now += 121
        self.tick(scope='Publication')
        self.now += 120
        self.tick(scope='Publication')
        self.assertEqual(len(self.calls), 1)
        self.assertIn('stale-monitor', self.calls[0][1]['text'])

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = pathlib.Path(self.temp.name)
        (self.root / 'config.json').write_text(json.dumps({'apiKey': 'private-alert-key', 'from': 'sender@example.test', 'to': 'recipient@example.test'}))
        self.calls = []
        self.now = time.time()
        self.reject = False
        owner = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                owner.calls.append((self.headers.get('Idempotency-Key'), json.loads(self.rfile.read(int(self.headers['Content-Length'])))))
                self.send_response(503 if owner.reject else 200)
                self.end_headers()
                self.wfile.write(b'{"id":"accepted-test-id"}')

        self.server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.health('ok')

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()
        self.temp.cleanup()

    def health(self, health, age=0, reason='blocked'):
        (self.root / 'monitor.json').write_text(json.dumps({'health': health, 'reason': reason if health == 'failed' else None, 'lastAttemptAt': self.now - age}))

    def tick(self, test=False, scope=None):
        clocked_cli = '''
import runpy
import sys
import time

now = float(sys.argv[1])
time.time = lambda: now
sys.argv = sys.argv[2:]
runpy.run_path(sys.argv[0], run_name='__main__')
'''
        args = [sys.executable, '-c', clocked_cli, str(self.now),
                str(pathlib.Path(__file__).with_name('sync-alert.py')),
                '--config', str(self.root / 'config.json'), '--monitor', str(self.root / 'monitor.json'),
                '--state', str(self.root / 'delivery.json'), '--mail-endpoint', f'http://127.0.0.1:{self.server.server_port}/emails']
        if (self.root / 'maintenance.json').exists():
            args.extend(['--maintenance', str(self.root / 'maintenance.json')])
        if test:
            args.append('--test')
        if scope:
            args.extend(['--scope', scope])
        result = subprocess.run(args, capture_output=True, text=True, timeout=10)
        self.assertNotIn('private-alert-key', result.stdout + result.stderr)
        return result

    def publication(self, cn, overseas=0, overseas_status='caught-up', cn_status='sent'):
        (self.root / 'monitor.json').write_text(json.dumps({
            'health': 'error', 'reason': 'replication-lag', 'lastAttemptAt': self.now,
            'streams': {'image2net': {'directions': {
                'cn': {'status': cn_status, 'cursor': cn},
                'overseas': {'status': overseas_status, 'cursor': overseas}}}}}))

    def test_bulk_progress_stays_quiet_but_a_stalled_direction_alerts(self):
        self.publication(10)
        self.assertEqual(self.tick(scope='Publication').returncode, 0)
        self.now += 180
        self.publication(35)
        self.assertEqual(self.tick(scope='Publication').returncode, 0)
        self.assertEqual(self.calls, [])

        # CN continues, but that cannot hide the opposite direction stalling.
        self.publication(35, overseas_status='retry')
        self.assertEqual(self.tick(scope='Publication').returncode, 0)
        self.now += 300
        self.publication(80, overseas_status='retry')
        self.assertEqual(self.tick(scope='Publication').returncode, 0)
        self.assertEqual(len(self.calls), 1)
        self.assertIn('replication-lag', self.calls[0][1]['text'])
        self.assertIn('image2net cn -> overseas, cursor 0, retry', self.calls[0][1]['text'])

    def test_progress_cannot_hide_thirty_minutes_of_backlog_or_a_block(self):
        self.publication(10)
        self.assertEqual(self.tick(scope='Publication').returncode, 0)
        self.now += 1800
        self.publication(500)
        self.assertEqual(self.tick(scope='Publication').returncode, 0)
        self.assertEqual(len(self.calls), 1)
        self.health('failed', reason='blocked')
        self.assertEqual(self.tick(scope='Publication').returncode, 0)
        self.assertEqual(len(self.calls), 2)
        self.assertIn('Status: blocked', self.calls[-1][1]['text'])

    def test_unknown_cursor_cannot_claim_progress(self):
        self.publication(None, cn_status='retry')
        self.assertEqual(self.tick(scope='Publication').returncode, 0)
        self.now += 120
        self.publication(None, cn_status='retry')
        self.assertEqual(self.tick(scope='Publication').returncode, 0)
        self.assertEqual(len(self.calls), 1)

    def test_healthy_service_sends_nothing(self):
        self.assertEqual(self.tick().returncode, 0)
        self.assertEqual(self.calls, [])

    def test_brief_recovery_does_not_close_an_incident(self):
        self.health('failed')
        self.assertEqual(self.tick().returncode, 0)
        self.health('ok')
        self.assertEqual(self.tick().returncode, 0)
        self.now += 180
        self.health('ok')
        self.assertEqual(self.tick().returncode, 0)
        self.now += 60
        self.health('failed')
        self.assertEqual(self.tick().returncode, 0)
        self.assertEqual(len(self.calls), 1)

    def test_short_maintenance_and_replication_delays_stay_quiet(self):
        for scope, reason, age in [
            ('Project', 'write-fenced', 0),
            ('Project', 'replication-lag', 0),
            ('Publication', None, 121),
            ('Publication', 'transport-or-invalid-status', 0),
        ]:
            with self.subTest(scope=scope, reason=reason):
                self.health('failed' if reason else 'ok', age=age, reason=reason)
                self.assertEqual(self.tick(scope=scope).returncode, 0)
                self.now += 45
                self.health('ok')
                self.assertEqual(self.tick(scope=scope).returncode, 0)
        self.assertEqual(self.calls, [])

    def test_sustained_outage_reports_once_until_stably_recovered(self):
        self.health('failed', reason='retry')
        self.assertEqual(self.tick().returncode, 0)
        self.now += 75
        self.health('failed', reason='replication-lag')
        self.assertEqual(self.tick().returncode, 0)
        self.assertEqual(self.calls, [])
        self.now += 45
        self.health('failed', reason='replication-lag')
        self.assertEqual(self.tick().returncode, 0)
        self.assertEqual(len(self.calls), 1)
        self.assertIn('Status: replication-lag', self.calls[0][1]['text'])

        self.health('ok')
        self.assertEqual(self.tick().returncode, 0)
        self.now += 45
        self.health('failed', reason='write-fenced')
        self.assertEqual(self.tick().returncode, 0)
        self.assertEqual(len(self.calls), 1)

        self.health('ok')
        self.assertEqual(self.tick().returncode, 0)
        self.now += 599
        self.health('ok')
        self.assertEqual(self.tick().returncode, 0)
        self.assertEqual(len(self.calls), 1)
        self.now += 1
        self.assertEqual(self.tick().returncode, 0)
        self.assertEqual(len(self.calls), 2)
        self.assertIn('RECOVERED', self.calls[1][1]['subject'])

    def test_publication_alert_identifies_the_independent_service(self):
        self.health('failed')
        self.assertEqual(self.tick(scope='Publication').returncode, 0)
        self.assertEqual(self.calls[0][1]['subject'], '[Canvas CN] Publication sync FAILURE')
        self.assertIn('canvas-cn-resource-sync.service', self.calls[0][1]['text'])

    def test_failure_is_deduplicated_and_recovery_is_announced(self):
        self.health('failed')
        self.assertEqual(self.tick().returncode, 0)
        self.assertEqual(self.tick().returncode, 0)
        self.assertEqual(len(self.calls), 1)
        self.health('ok')
        self.assertEqual(self.tick().returncode, 0)
        self.assertEqual(len(self.calls), 1)
        self.now += 600
        self.health('ok')
        self.assertEqual(self.tick().returncode, 0)
        self.assertEqual(len(self.calls), 2)

    def test_journal_capacity_alert_escalates_an_open_sync_failure(self):
        self.health('failed', reason='replication-lag')
        self.assertEqual(self.tick().returncode, 0)
        self.now += 120
        self.health('failed', reason='replication-lag')
        self.assertEqual(self.tick().returncode, 0)
        self.assertEqual(len(self.calls), 1)

        self.health('failed', reason='journal-capacity')
        self.assertEqual(self.tick().returncode, 0)
        self.assertEqual(len(self.calls), 2)
        self.assertIn('Status: journal-capacity', self.calls[-1][1]['text'])
        self.assertEqual(self.tick().returncode, 0)
        self.assertEqual(len(self.calls), 2)

    def test_open_incident_never_sends_an_hourly_reminder(self):
        self.health('failed')
        self.assertEqual(self.tick().returncode, 0)
        self.now += 3590
        self.health('ok')
        self.assertEqual(self.tick().returncode, 0)

        self.now += 10
        self.health('failed', reason='write-fenced')
        self.assertEqual(self.tick().returncode, 0)
        self.assertEqual(len(self.calls), 1)
        self.now += 120
        self.health('failed', reason='write-fenced')
        self.assertEqual(self.tick().returncode, 0)
        self.assertEqual(len(self.calls), 1)

    def test_healthy_tick_breaks_failure_confirmation_during_mail_retry(self):
        self.health('failed', reason='retry')
        self.assertEqual(self.tick().returncode, 0)
        self.now += 30
        self.reject = True
        self.assertNotEqual(self.tick(test=True).returncode, 0)

        self.now += 30
        self.health('ok')
        self.reject = False
        self.assertEqual(self.tick().returncode, 0)
        self.assertEqual(self.calls[0], self.calls[1])

        self.now += 61
        self.health('failed', reason='retry')
        self.assertEqual(self.tick().returncode, 0)
        self.assertEqual(len(self.calls), 2)

    def test_existing_retry_window_survives_upgrade(self):
        state_path = self.root / 'delivery.json'
        state_path.write_text(json.dumps({'retrySince': self.now - 121}))
        self.health('failed', reason='retry')
        self.assertEqual(self.tick().returncode, 0)
        self.assertEqual(len(self.calls), 1)

    def test_stale_tick_is_detected_independently_of_sync_timer(self):
        self.health('ok', age=121)
        self.assertEqual(self.tick().returncode, 0)
        self.now += 60
        self.assertEqual(self.tick().returncode, 0)
        self.assertEqual(self.calls, [])
        self.now += 60
        self.assertEqual(self.tick().returncode, 0)
        self.assertEqual(len(self.calls), 1)
        self.assertIn('stale-monitor', self.calls[0][1]['text'])

    def test_release_failure_is_immediate_but_recovery_must_stay_healthy(self):
        self.health('failed', reason='release-rolled-back')
        self.assertEqual(self.tick(scope='Release').returncode, 0)
        self.assertEqual(len(self.calls), 1)
        self.assertEqual(self.calls[0][1]['subject'], '[Canvas CN] Release sync FAILURE')

        self.health('ok')
        self.assertEqual(self.tick(scope='Release').returncode, 0)
        self.assertEqual(len(self.calls), 1)
        self.now += 60
        self.health('failed', reason='release-failed')
        self.assertEqual(self.tick(scope='Release').returncode, 0)
        self.assertEqual(len(self.calls), 1)
        self.health('ok')
        self.assertEqual(self.tick(scope='Release').returncode, 0)
        self.now += 599
        self.health('ok')
        self.assertEqual(self.tick(scope='Release').returncode, 0)
        self.assertEqual(len(self.calls), 1)
        self.now += 1
        self.assertEqual(self.tick(scope='Release').returncode, 0)
        self.assertEqual(len(self.calls), 2)
        self.assertEqual(self.calls[1][1]['subject'], '[Canvas CN] Release sync RECOVERED')

    def test_release_write_fence_escalates_an_open_transport_incident_once(self):
        self.health('failed', reason='transport-or-invalid-status')
        self.assertEqual(self.tick(scope='Release').returncode, 0)
        self.now += 60
        (self.root / 'monitor.json').write_text(json.dumps({
            'health': 'failed', 'reason': 'release-failed', 'status': 'uncertain-write',
            'lastAttemptAt': self.now,
        }))
        self.assertEqual(self.tick(scope='Release').returncode, 0)
        self.assertEqual(self.tick(scope='Release').returncode, 0)
        self.assertEqual(len(self.calls), 2)
        self.assertIn('Status: uncertain-write', self.calls[1][1]['text'])

    def test_release_retry_grace_resets_after_health(self):
        self.health('failed', reason='retry')
        self.assertEqual(self.tick(scope='Release').returncode, 0)
        self.now += 45
        self.health('ok')
        self.assertEqual(self.tick(scope='Release').returncode, 0)

        self.now += 80
        self.health('failed', reason='retry')
        self.assertEqual(self.tick(scope='Release').returncode, 0)
        self.assertEqual(self.calls, [])
        self.now += 120
        self.health('failed', reason='retry')
        self.assertEqual(self.tick(scope='Release').returncode, 0)
        self.assertEqual(len(self.calls), 1)
        self.assertIn('Status: retry', self.calls[0][1]['text'])

    def test_project_failure_mail_identifies_checkpoint_without_repeating_as_it_changes(self):
        path = self.root / 'monitor.json'
        report = {'health': 'failed', 'reason': 'blocked', 'lastAttemptAt': self.now,
                  'direction': 'pull', 'stage': 'peer-pull', 'httpStatus': 403,
                  'received': 14, 'acknowledged': 4, 'pending': 3}
        path.write_text(json.dumps(report))
        self.tick()
        report['received'] = 15
        path.write_text(json.dumps(report))
        self.tick()
        self.assertEqual(len(self.calls), 1)
        self.assertIn('overseas -> cn, cursor 14, peer-pull HTTP 403', self.calls[0][1]['text'])

    def test_lost_mail_response_reuses_same_message_and_key(self):
        self.health('failed')
        self.reject = True
        self.assertNotEqual(self.tick().returncode, 0)
        self.reject = False
        self.assertEqual(self.tick().returncode, 0)
        self.assertEqual(self.calls[0], self.calls[1])

    def test_urgent_condition_survives_retry_of_an_earlier_alert(self):
        self.health('failed', reason='retry')
        self.assertEqual(self.tick().returncode, 0)
        self.now += 120
        self.health('failed', reason='retry')
        self.reject = True
        self.assertNotEqual(self.tick().returncode, 0)

        self.now += 30
        self.health('failed', reason='journal-capacity')
        self.reject = False
        self.assertEqual(self.tick().returncode, 0)
        self.assertEqual(self.calls[0], self.calls[1])

        self.now += 30
        self.health('ok')
        self.assertEqual(self.tick().returncode, 0)
        self.assertEqual(len(self.calls), 3)
        self.assertIn('Status: journal-capacity', self.calls[-1][1]['text'])

    def test_urgent_condition_survives_retry_of_confirmed_recovery(self):
        self.health('failed')
        self.assertEqual(self.tick().returncode, 0)
        self.health('ok')
        self.assertEqual(self.tick().returncode, 0)
        self.now += 600
        self.health('ok')
        self.reject = True
        self.assertNotEqual(self.tick().returncode, 0)

        self.now += 30
        self.health('failed', reason='journal-capacity')
        self.reject = False
        self.assertEqual(self.tick().returncode, 0)
        self.assertEqual(self.calls[1], self.calls[2])

        self.now += 30
        self.health('ok')
        self.assertEqual(self.tick().returncode, 0)
        self.assertEqual(len(self.calls), 4)
        self.assertIn('Status: journal-capacity', self.calls[-1][1]['text'])

    def test_recovery_confirmation_continues_during_failure_delivery_retry(self):
        self.health('failed')
        self.reject = True
        self.assertNotEqual(self.tick().returncode, 0)
        self.now += 30
        self.health('ok')
        self.assertNotEqual(self.tick().returncode, 0)

        self.now += 600
        self.health('ok')
        self.reject = False
        self.assertEqual(self.tick().returncode, 0)
        self.assertEqual(self.calls[0], self.calls[2])
        self.assertEqual(self.tick().returncode, 0)
        self.assertEqual(len(self.calls), 4)
        self.assertIn('RECOVERED', self.calls[-1][1]['subject'])

    def test_explicit_test_is_sent_once_and_not_followed_by_recovery(self):
        self.assertEqual(self.tick(test=True).returncode, 0)
        self.assertEqual(self.tick(test=True).returncode, 0)
        self.assertEqual(self.tick().returncode, 0)
        self.assertEqual(len(self.calls), 1)

    def test_expired_uncertain_send_requires_reconciliation(self):
        self.reject = True
        self.assertNotEqual(self.tick(test=True).returncode, 0)
        state_path = self.root / 'delivery.json'
        state = json.loads(state_path.read_text())
        state['pending']['createdAt'] = time.time() - 24 * 3600
        state_path.write_text(json.dumps(state))
        self.reject = False
        self.assertNotEqual(self.tick(test=True).returncode, 0)
        self.assertEqual(len(self.calls), 1)
        self.assertIn('pending', json.loads(state_path.read_text()))


if __name__ == '__main__':
    unittest.main()
