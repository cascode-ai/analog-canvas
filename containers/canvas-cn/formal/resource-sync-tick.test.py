"""Publication pump acceptance through its CLI and peer HTTP boundary."""
import gzip
import hashlib
import importlib.util
import json
import pathlib
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

SCRIPT = pathlib.Path(__file__).with_name('resource-sync-tick.py')


def request_body(handler):
    body = handler.rfile.read(int(handler.headers['Content-Length']))
    return json.loads(gzip.decompress(body) if handler.headers.get('Content-Encoding') == 'gzip' else body)


class Peers:
    """Two loopback regions answering one Handler, with runner files in a temporary folder."""

    def __init__(self, handler, sources=()):
        self.servers = []
        for region in ['cn', 'overseas']:
            server = ThreadingHTTPServer(('127.0.0.1', 0), handler)
            server.region = region
            threading.Thread(target=server.serve_forever, daemon=True).start()
            self.servers.append(server)
        self.folder = tempfile.TemporaryDirectory()
        self.root = pathlib.Path(self.folder.name)
        (self.root/'token').write_text('test-peer-token')
        registry = json.loads((SCRIPT.parents[3]/'config/gallery-sources.json').read_text(encoding='utf-8'))
        registry['sources'] = [{'key': key} for key in sources]
        (self.root/'sources').write_text(json.dumps(registry))
        (self.root/'config').write_text(json.dumps({
            'localOrigin': f'http://127.0.0.1:{self.servers[0].server_port}',
            'peerOrigin': f'http://127.0.0.1:{self.servers[1].server_port}',
            'localTokenFile': str(self.root/'token'), 'peerTokenFile': str(self.root/'token')}))

    def tick(self, seconds='1', *options):
        command = [sys.executable, str(SCRIPT), '--config', str(self.root/'config'),
                   '--sources', str(self.root/'sources'), '--state', str(self.root/'state'),
                   '--max-seconds', seconds, *options]
        result = subprocess.run(command, text=True, capture_output=True, timeout=60)
        self.output = result.stdout + result.stderr
        return result

    def state(self):
        return json.loads((self.root/'state').read_text())

    def close(self):
        for server in self.servers:
            server.shutdown()
            server.server_close()
        self.folder.cleanup()


class PumpTest(unittest.TestCase):
    def test_idle_stores_stay_fresh_and_busy_stores_get_spare_capacity(self):
        spec = importlib.util.spec_from_file_location('fixture', SCRIPT.with_name('resource_benchmark.py'))
        fixture = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(fixture)
        run = fixture.run
        for count in (5, 6):
            idle = run(SCRIPT, count, 2, 'empty')
            self.assertEqual((idle['incomplete'], idle['confirmed'], idle['stale']), (0, 0, 0))
        healthy = run(SCRIPT, 5, 2, 'saturated')
        self.assertGreaterEqual(healthy['perMinute'], 15)
        pressure = run(SCRIPT, 5, 2, 'pressure')
        self.assertGreater(pressure['confirmed'], 0)
        self.assertLess(pressure['confirmed'], healthy['confirmed'])
        unknown = run(SCRIPT, 5, 2, 'unknown')
        self.assertEqual((unknown['gallery'], unknown['confirmed']), ('blocked', 0))
        self.assertEqual(unknown['unknown'], 1)
        large = run(SCRIPT, 5, 2, 'large')
        self.assertEqual(large['confirmed'], 1)
        self.assertLess(large['incomplete'], 4)
        self.assertEqual(large['stale'], 0)
        self.assertEqual(run(SCRIPT, 5, 2, 'large-pressure')['confirmed'], 1)
        stall = run(SCRIPT, 6, 2, 'stall')
        self.assertEqual(stall['stalled'], 'retry')
        self.assertGreater(stall['confirmed'], 0)

    def test_entrance_pressure_reaches_the_pump_when_local_replication_bypasses_ingress(self):
        probes = []

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                self.send_response(200)
                if self.path == '/__regional/health':
                    probes.append(self.headers.get('Authorization'))
                    self.send_header('X-Canvas-Foreground-Wait-Ms', '250')
                    self.end_headers()
                    self.wfile.write(b'{"ready":true}')
                    return
                self.end_headers()
                self.wfile.write(json.dumps(dict(region=self.server.region, received=None,
                                                 epoch='test', sequence=0, event=None)).encode())

        peers = Peers(Handler)
        self.addCleanup(peers.close)
        result = peers.tick('10', '--entrance-port', str(peers.servers[0].server_port))
        self.assertEqual(result.returncode, 0, peers.output)
        self.assertEqual(probes, [None])
        self.assertTrue(peers.state()['evidence']['throttled'])
        self.assertEqual(peers.state()['status'], 'caught-up')

    def test_recovered_single_frees_its_store_before_the_next_tick(self):
        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                self.send_response(200)
                self.end_headers()
                self.wfile.write(json.dumps(dict(region=self.server.region, received=None, epoch='test',
                                                 sequence=0, event=None)).encode())

        peers = Peers(Handler, sources=['image2net'])
        try:
            (peers.root/'state').write_text(json.dumps({
                'slowSingle': {'stream': 'image2net-activity', 'source': 1}}))
            peers.tick('10')
            self.assertEqual(peers.state()['status'], 'caught-up')
            self.assertEqual(peers.state()['evidence']['unknown'], 0)
        finally:
            peers.close()

    def test_advertised_incompatibility_blocks_even_idle_delivery(self):
        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                self.send_response(200)
                if self.server.region == 'cn' and '/fixture-interactions/' in self.path:
                    self.send_header('X-Canvas-Resource-Version', '3')
                self.end_headers()
                self.wfile.write(json.dumps(dict(region=self.server.region, received=None, epoch='test',
                                                 sequence=0, event=None)).encode())

        peers = Peers(Handler, sources=['fixture'])
        try:
            peers.tick('10')
            streams = peers.state()['streams']
            self.assertEqual(streams['fixture']['status'], 'caught-up')
            for direction in streams['fixture-interactions']['directions'].values():
                self.assertEqual(direction['reason'], 'resource-version-unsupported')
        finally:
            peers.close()

    def test_rejects_stream_collisions_before_observing_a_fixture_dataset(self):
        peers = Peers(BaseHTTPRequestHandler, sources=['fixture', 'fixture-opens'])
        try:
            result = peers.tick()
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(peers.state()['status'], 'blocked')
            self.assertNotIn('streams', peers.state())
        finally:
            peers.close()

    def test_copies_a_saved_card_through_the_authenticated_local_replica(self):
        saved = []
        peak = active = 0
        lock = threading.Lock()
        public_reads = []
        key = {'entryId': 'amp42', 'digest': 'a' * 64}
        pending = {'entryId': 'pending', 'digest': 'b' * 64}
        denied = {'entryId': 'denied', 'digest': 'c' * 64}
        malformed = {'entryId': 'malformed', 'digest': 'd' * 64}
        jobs = [key, pending, denied, malformed]
        answer = {'readings': [{'source': 'author', 'label': '\ud800', 'value': '62', 'unit': 'dB'}]}
        regional_agent = 'Analog-Canvas-Regional/1 (+https://analog-canvas.tokenzhang.com)'

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def respond(self, value, offers_cards=False):
                self.send_response(200)
                if offers_cards:
                    self.send_header('X-Canvas-Gallery-Card-Jobs', '1')
                self.end_headers()
                self.wfile.write(json.dumps(value).encode())

            def do_GET(self):
                nonlocal active, peak
                local = self.server.region == 'cn'
                if self.path == '/__regional/health':
                    self.send_response(200)
                    self.send_header('X-Canvas-Foreground-Wait-Ms', '250')
                    self.end_headers()
                    self.wfile.write(b'{"ready":true}')
                    return
                if self.path.startswith('/api/resource-actions/card-summary?'):
                    with lock:
                        active += 1
                        peak = max(active, peak)
                    time.sleep(.04)
                    with lock:
                        active -= 1
                    agent = self.headers.get('User-Agent')
                    public_reads.append((self.path, self.headers.get('Authorization'), agent))
                    if agent != regional_agent or 'entryId=denied' in self.path:
                        return self.send_error(403)
                    if 'entryId=pending' in self.path:
                        return self.send_error(404)
                    if 'entryId=malformed' in self.path:
                        return self.respond({'unrecognized': True})
                    return self.respond(answer)
                if self.path == '/api/resource-sync/gallery/status?card-jobs=1':
                    return self.respond({'jobs': [*jobs, {'entryId': 'invalid/id', 'digest': 'a' * 64}]})
                if self.path.endswith('/status'):
                    return self.respond({'region': self.server.region, 'received': None},
                                        local and self.path == '/api/resource-sync/gallery/status')
                self.respond({'event': None, 'region': self.server.region, 'sequence': 0})

            def do_POST(self):
                if self.path == '/api/resource-sync/gallery/changes?card-jobs=1':
                    body = request_body(self)
                    saved.append((body, self.headers.get('Authorization')))
                    return self.respond({'saved': body['selection'] is not None})
                self.send_error(404)

        peers = Peers(Handler)
        try:
            self.assertEqual(peers.tick('5').returncode, 0, peers.output)
            self.assertEqual(peers.state()['galleryCards'], 1)
            self.assertCountEqual(saved, [
                ({**key, 'selection': answer}, 'Bearer test-peer-token'),
                ({**pending, 'selection': None}, 'Bearer test-peer-token'),
                ({**denied, 'selection': None}, 'Bearer test-peer-token'),
                ({**malformed, 'selection': None}, 'Bearer test-peer-token'),
            ])
            self.assertCountEqual(public_reads, [
                (f"/api/resource-actions/card-summary?entryId={job['entryId']}&digest={job['digest']}",
                 None, regional_agent) for job in jobs
            ])
            peak = 0
            result = peers.tick('5', '--entrance-port', str(peers.servers[0].server_port))
            self.assertEqual(result.returncode, 0, peers.output)
            self.assertEqual(peak, 1)
            self.assertEqual(peers.state()['galleryCards'], 1)
        finally:
            peers.close()

    def test_uses_only_verified_durable_receipts_after_a_duplicate(self):
        cursor = 3
        receiver_epoch = 'first'
        reply = 'legacy'
        deliveries = []

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def respond(self, value):
                self.send_response(200)
                self.end_headers()
                self.wfile.write(json.dumps(value).encode())

            def do_GET(self):
                region, stream = self.server.region, self.path.split('/')[3]
                if self.path.endswith('/status'):
                    received = {'epoch': receiver_epoch, 'sequence': cursor} if (region, stream) == ('cn', 'gallery') else None
                    return self.respond({'region': region, 'received': received})
                after = int(self.path.split('after=')[1])
                if (region, stream, after) == ('overseas', 'gallery', 3):
                    event = {'origin': region, 'stream': stream, 'epoch': 'first', 'after': 3, 'sequence': 4}
                    payload = json.dumps(event)
                    return self.respond({'payload': payload, 'digest': hashlib.sha256(payload.encode()).hexdigest()})
                self.respond({'event': None, 'region': region, 'epoch': 'first', 'sequence': after})

            def do_POST(self):
                nonlocal cursor, receiver_epoch
                envelope = request_body(self)
                event = json.loads(envelope['payload'])
                deliveries.append(event['sequence'])
                # Another consumer already applied this record and its successor.
                cursor = 5
                if reply == 'legacy-different-epoch':
                    receiver_epoch = 'other'
                if reply.startswith('legacy'):
                    return self.respond({'sequence': cursor, 'duplicate': True})
                receipt = {key: event[key] for key in ('origin', 'stream', 'epoch', 'sequence')}
                receipt['digest'] = envelope['digest'] if reply == 'exact' else '0' * 64
                self.respond({'sequence': 4, 'duplicate': True, 'appliedThrough': 5, 'receipt': receipt})

        for reply, outcome in [('legacy', 'caught-up'), ('exact', 'caught-up'),
                               ('legacy-different-epoch', 'blocked'), ('wrong-digest', 'blocked')]:
            with self.subTest(reply=reply):
                cursor = 3
                receiver_epoch = 'first'
                deliveries.clear()
                peers = Peers(Handler)
                try:
                    caught_up = outcome == 'caught-up'
                    self.assertEqual(peers.tick('5').returncode, 0 if caught_up else 1, peers.output)
                    gallery = peers.state()['streams']['gallery']['directions']['cn']
                    self.assertEqual((gallery['status'], gallery['cursor']), (outcome, 5 if caught_up else 3))
                    self.assertEqual(gallery['reason'], None if caught_up else 'invalid-durable-receipt')
                    self.assertEqual(deliveries, [4])
                finally:
                    peers.close()

    def test_resumes_the_verified_prefix_after_a_partial_batch(self):
        cursor = 3
        posts = []
        capped = [4, 6]

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def respond(self, value, advertises=False):
                self.send_response(200)
                if advertises or self.headers.get('X-Canvas-Resource-Batch') == '2':
                    self.send_header('X-Canvas-Resource-Batch', '2')
                self.end_headers()
                self.wfile.write(json.dumps(value).encode())

            def do_GET(self):
                region, stream = self.server.region, self.path.split('/')[3]
                down = (region, stream) == ('cn', 'gallery')
                if self.path.endswith('/status'):
                    received = {'epoch': 'first', 'sequence': cursor} if down else None
                    return self.respond({'region': region, 'received': received}, advertises=down)
                after = int(self.path.split('after=')[1])
                if self.headers.get('X-Canvas-Resource-Batch') == '2':
                    envelopes = []
                    previous = after
                    for seq in capped:
                        if seq <= previous:
                            continue
                        event = {'origin': region, 'stream': stream, 'epoch': 'first',
                                 'after': previous, 'sequence': seq}
                        payload = json.dumps(event)
                        envelopes.append({'payload': payload, 'digest': hashlib.sha256(payload.encode()).hexdigest()})
                        previous = seq
                    return self.respond({'region': region, 'epoch': 'first', 'after': after,
                                         'head': 6, 'pending': len(envelopes), 'useSingle': False,
                                         'envelopes': envelopes})
                self.respond({'event': None, 'region': region, 'epoch': 'first', 'sequence': after})

            def do_POST(self):
                nonlocal cursor
                envelopes = request_body(self)
                posts.append([json.loads(item['payload'])['sequence'] for item in envelopes])
                first = envelopes[0]
                event = json.loads(first['payload'])
                cursor = event['sequence']
                receipt = {key: event[key] for key in ('origin', 'stream', 'epoch', 'sequence')}
                receipt['digest'] = first['digest']
                result = {'sequence': cursor, 'appliedThrough': cursor, 'receipt': receipt}
                self.respond({'receipts': [result], **({'failure': {'error': 'identity-unavailable', 'status': 503}}
                                                       if len(envelopes) > 1 else {})})

        peers = Peers(Handler)
        try:
            self.assertEqual(peers.tick('5').returncode, 0, peers.output)
            state = peers.state()
            gallery = state['streams']['gallery']['directions']['cn']
            self.assertEqual((gallery['status'], gallery['cursor']), ('retry', 4))
            self.assertEqual(state['transferred'], 1)
            self.assertEqual(peers.tick('5').returncode, 0, peers.output)
            gallery = peers.state()['streams']['gallery']['directions']['cn']
            self.assertEqual((gallery['status'], gallery['cursor']), ('caught-up', 6))
            self.assertEqual(posts, [[4, 6], [6]])
        finally:
            peers.close()

    def test_uses_single_snapshots_for_legacy_peers_and_overlarge_pages(self):
        mode = 'legacy'
        cursor = 0
        paths = []

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def respond(self, value, status=200, batch=False):
                self.send_response(status)
                if batch or (mode != 'legacy' and self.command == 'GET'
                             and self.headers.get('X-Canvas-Resource-Batch') == '2'):
                    self.send_header('X-Canvas-Resource-Batch', '2')
                self.end_headers()
                self.wfile.write(json.dumps(value).encode())

            def do_GET(self):
                region, stream = self.server.region, self.path.split('/')[3]
                down = (region, stream) == ('cn', 'gallery')
                if self.path.endswith('/status'):
                    received = {'epoch': 'first', 'sequence': cursor} if down and cursor else None
                    return self.respond({'region': region, 'received': received}, batch=down)
                after = int(self.path.split('after=')[1])
                if mode != 'legacy' and self.headers.get('X-Canvas-Resource-Batch') == '2':
                    envelopes = []
                    if mode in ('old-target', 'switching-target', 'unmarked-commit') and after == 0:
                        payload = json.dumps({'origin': region, 'stream': stream, 'epoch': 'first',
                                              'after': after, 'sequence': 1})
                        envelopes.append({'payload': payload, 'digest': hashlib.sha256(payload.encode()).hexdigest()})
                    return self.respond({'region': 'overseas', 'epoch': 'first', 'after': after,
                                         'head': 1, 'pending': 1 - after,
                                         'useSingle': mode == 'large' and after == 0, 'envelopes': envelopes})
                if (region, stream, after) == ('overseas', 'gallery', 0):
                    payload = json.dumps({'origin': region, 'stream': stream, 'epoch': 'first',
                                          'after': after, 'sequence': 1})
                    return self.respond({'payload': payload, 'digest': hashlib.sha256(payload.encode()).hexdigest()})
                self.respond({'event': None, 'region': region, 'epoch': 'first', 'sequence': after})

            def do_POST(self):
                nonlocal cursor
                batched = self.headers.get('X-Canvas-Resource-Batch') == '2'
                paths.append((self.path, batched))
                if batched:
                    if mode == 'unmarked-commit':
                        cursor = 1
                        return self.respond({'sequence': cursor})
                    if mode == 'switching-target':
                        return self.respond({'error': 'not-found'}, status=404)
                    return self.respond({'error': 'invalid-resource-envelope'}, status=400)
                cursor = json.loads(request_body(self)['payload'])['sequence']
                self.respond({'sequence': cursor})

        for mode in ('legacy', 'large', 'old-target', 'switching-target', 'unmarked-commit'):
            with self.subTest(mode=mode):
                cursor = 0
                paths.clear()
                peers = Peers(Handler)
                try:
                    self.assertEqual(peers.tick('5').returncode, 0, peers.output)
                    gallery = peers.state()['streams']['gallery']['directions']['cn']
                    self.assertEqual((gallery['status'], gallery['cursor']), ('caught-up', 1))
                    expected = [('/api/resource-sync/gallery/changes', False)]
                    if mode in ('old-target', 'switching-target'):
                        expected.insert(0, ('/api/resource-sync/gallery/changes', True))
                    if mode == 'unmarked-commit':
                        expected = [('/api/resource-sync/gallery/changes', True)]
                    self.assertEqual(paths, expected)
                finally:
                    peers.close()

    def test_stalled_peer_does_not_expire_independent_observations(self):
        observed = threading.Event()

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                stream = self.path.split('/')[3]
                if stream == 'gallery' and self.server.region == 'overseas':
                    observed.wait(3)
                    self.close_connection = True
                    return
                self.send_response(200)
                self.end_headers()
                self.wfile.write(json.dumps(dict(region=self.server.region, received=None,
                                                 epoch='test', sequence=0, event=None)).encode())
                if stream == 'late' and '/changes' in self.path:
                    observed.set()

        peers = Peers(Handler, sources=['first', 'late'])
        try:
            peers.tick('2')
            self.assertEqual(peers.state()['streams']['late']['status'], 'caught-up')
            self.assertEqual(peers.state()['streams']['gallery']['status'], 'retry')
        finally:
            observed.set()
            peers.close()

    def test_one_failed_batch_leaves_other_stores_running_in_parallel(self):
        publications = ('gallery', 'components', 'late')
        cursor = dict.fromkeys(publications, 0)
        concurrent = threading.Barrier(3, timeout=3)
        delivered = {name: [] for name in publications}

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def respond(self, value, status=200, batch=False):
                self.send_response(status)
                if batch or self.headers.get('X-Canvas-Resource-Batch') == '2':
                    self.send_header('X-Canvas-Resource-Batch', '2')
                self.end_headers()
                self.wfile.write(json.dumps(value).encode())

            def do_GET(self):
                region, stream = self.server.region, self.path.split('/')[3]
                if self.path.endswith('/status'):
                    supports = region == 'cn' and stream in cursor
                    seq = cursor.get(stream, 0) if supports else 0
                    return self.respond({'region': region, 'received': {'epoch': 'e', 'sequence': seq} if seq else None},
                                        batch=supports)
                after = int(self.path.split('after=')[1])
                if self.headers.get('X-Canvas-Resource-Batch') == '2':
                    envelopes = []
                    if after < 2:
                        event = {'origin': region, 'stream': stream, 'epoch': 'e',
                                 'after': after, 'sequence': after + 1}
                        payload = json.dumps(event)
                        envelopes.append({'payload': payload, 'digest': hashlib.sha256(payload.encode()).hexdigest()})
                    return self.respond({'region': region, 'epoch': 'e', 'after': after, 'head': 2,
                                         'pending': 2 - after, 'envelopes': envelopes, 'useSingle': False})
                self.respond({'event': None, 'region': region, 'epoch': 'e', 'sequence': after})

            def do_POST(self):
                item, = request_body(self)
                event = json.loads(item['payload'])
                stream, seq = event['stream'], event['sequence']
                if seq == 2:
                    # No serial second-page delivery can pass this barrier.
                    concurrent.wait()
                    if stream == 'gallery':
                        return self.respond({'error': 'identity-unavailable'}, status=503)
                if event['after'] != cursor[stream]:
                    return self.respond({'error': 'resource-cursor-mismatch'}, status=409)
                delivered[stream].append(seq)
                cursor[stream] = seq
                receipt = {key: event[key] for key in ('origin', 'stream', 'epoch', 'sequence')}
                receipt['digest'] = item['digest']
                self.respond({'receipts': [{'sequence': seq, 'appliedThrough': seq, 'receipt': receipt}]})

        peers = Peers(Handler, sources=['late'])
        try:
            self.assertEqual(peers.tick('10').returncode, 0, peers.output)
            streams = peers.state()['streams']
            self.assertEqual(delivered, {'gallery': [1], 'components': [1, 2], 'late': [1, 2]})
            self.assertEqual(streams['gallery']['directions']['cn']['status'], 'retry')
            self.assertEqual(streams['late']['directions']['cn']['status'], 'caught-up')
        finally:
            peers.close()

    def test_budgeted_ticks_resume_late_streams_without_skipping_the_durable_cursor(self):
        """Healthy but slow peer reads must not repeatedly starve the tail."""
        cursors = {('cn', 'late-activity'): 7}
        delivered = []
        visited = set()
        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def respond(self, value):
                self.send_response(200)
                self.end_headers()
                try:
                    self.wfile.write(json.dumps(value).encode())
                except ConnectionError:
                    pass  # A bounded tick can close its last healthy request.

            def do_GET(self):
                region, stream = self.server.region, self.path.split('/')[3]
                if region == 'overseas':
                    time.sleep(.14)
                if self.path.endswith('/status'):
                    return self.respond({'region': region, 'received': {'epoch': 'e', 'sequence': cursors.get((region, stream), 0)}})
                after = int(self.path.split('after=')[1])
                visited.add((region, stream))
                if (region, stream) == ('overseas', 'late-activity') and after == 7:
                    payload = json.dumps({'origin': region, 'stream': stream, 'after': 7, 'sequence': 8})
                    return self.respond({'payload': payload, 'digest': hashlib.sha256(payload.encode()).hexdigest()})
                self.respond({'event': None, 'region': region, 'epoch': 'e', 'sequence': after})

            def do_POST(self):
                event = json.loads(request_body(self)['payload'])
                key = (self.server.region, event['stream'])
                if event['after'] != cursors.get(key, 0):
                    self.send_response(409)
                    self.end_headers()
                    return
                delivered.append((event['after'], event['sequence']))
                cursors[key] = event['sequence']
                # Commit succeeds but the reply is lost. The next tick must
                # read the receiver's cursor instead of replaying monitor state.
                self.close_connection = True

        peers = Peers(Handler, sources=['late'])
        try:
            old = time.time() - 300
            # The monitor is observational: a restored/misleading cursor must
            # not skip the actual receiver's pending record 8.
            (peers.root/'state').write_text(json.dumps({'lastCaughtUpAt': old, 'streams': {
                'late-activity': {'directions': {'cn': {'status': 'caught-up', 'reason': None,
                    'cursor': 999, 'observedAt': time.time()}}}}}))
            snapshots = []
            for _ in range(10):
                peers.tick()
                self.assertNotIn('test-peer-token', peers.output)
                snapshots.append(peers.state())
                if snapshots[-1]['status'] == 'caught-up' and delivered == [(7, 8)]:
                    break
            self.assertEqual(cursors[('cn', 'late-activity')], 8)
            self.assertEqual(delivered, [(7, 8)])
            self.assertEqual(visited, {(region, stream) for region in ('cn', 'overseas')
                                     for stream in ('gallery', 'components', 'late', 'gallery-interactions',
                                                    'late-interactions', 'gallery-opens', 'late-opens',
                                                    'gallery-activity', 'late-activity')})
            state = peers.state()
            self.assertEqual((state['status'], state['health']), ('caught-up', 'ok'), state)
            observations = [direction['observedAt'] for stream in state['streams'].values()
                            for direction in stream['directions'].values()]
            self.assertEqual(state['lastCaughtUpAt'], min(observations))
            self.assertLess(state['lastCaughtUpAt'], state['lastAttemptAt'])
            self.assertTrue(any(snapshots[0]['streams'][name]['directions'][target]['observedAt']
                                == snapshots[1]['streams'][name]['directions'][target]['observedAt']
                                for name in state['streams'] for target in ('cn', 'overseas')))
            # A partial visit cannot renew evidence that has expired.
            state['lastCaughtUpAt'] = old
            for stream in state['streams'].values():
                for direction in stream['directions'].values():
                    direction['observedAt'] = old
            (peers.root/'state').write_text(json.dumps(state))
            self.assertEqual(peers.tick().returncode, 1)
            stale = peers.state()
            self.assertEqual((stale['health'], stale['reason']), ('error', 'replication-lag'))
            self.assertEqual(stale['lastCaughtUpAt'], old)
            self.assertTrue(any(direction['reason'] == 'stale-observation'
                                for stream in stale['streams'].values() for direction in stream['directions'].values()))
        finally:
            peers.close()

    def test_whole_tick_timeout_yields_to_other_streams_and_preserves_unvisited_refusal(self):
        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                region = self.server.region
                if region == 'cn' and self.path == '/api/resource-sync/gallery/status':
                    time.sleep(1.2)
                body = ({'region': region, 'received': None} if self.path.endswith('/status')
                        else {'event': None, 'region': region, 'epoch': 'e', 'sequence': 0})
                try:
                    self.send_response(200)
                    self.end_headers()
                    self.wfile.write(json.dumps(body).encode())
                except ConnectionError:
                    pass

        peers = Peers(Handler)
        try:
            old = time.time() - 300
            refused = {'status': 'blocked', 'reason': 'source-epoch-changed', 'cursor': 7, 'observedAt': old}
            (peers.root/'state').write_text(json.dumps({'lastCaughtUpAt': old, 'streams': {
                'gallery-activity': {'directions': {'cn': refused}}}}))
            self.assertEqual(peers.tick().returncode, 1)
            state = peers.state()
            self.assertEqual((state['status'], state['reason']), ('blocked', 'blocked'))
            self.assertEqual(state['streams']['gallery-activity']['directions']['cn'], refused)
            self.assertEqual(state['lastCaughtUpAt'], old)
            self.assertEqual(peers.tick().returncode, 1)
            state = peers.state()
            self.assertEqual(state['streams']['gallery-activity']['status'], 'caught-up')
            self.assertEqual(state['streams']['gallery']['directions']['cn']['status'], 'pending')
            self.assertEqual(state['reason'], 'replication-lag')
            self.assertEqual(state['lastCaughtUpAt'], old)
        finally:
            peers.close()

    def test_new_event_invalidates_cached_catch_up_before_a_budget_limited_post(self):
        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                region, stream = self.server.region, self.path.split('/')[3]
                if self.path.endswith('/status'):
                    value = {'region': region, 'received': {'epoch': 'e', 'sequence': 0}}
                else:
                    payload = json.dumps({'origin': region, 'stream': stream, 'after': 0, 'sequence': 1})
                    value = {'payload': payload, 'digest': hashlib.sha256(payload.encode()).hexdigest()}
                self.send_response(200)
                self.end_headers()
                self.wfile.write(json.dumps(value).encode())

            def do_POST(self):
                request_body(self)
                time.sleep(1.2)
                self.close_connection = True

        peers = Peers(Handler)
        try:
            previous = time.time() - 1
            observed = {'status': 'caught-up', 'reason': None, 'cursor': 0, 'observedAt': previous}
            (peers.root/'state').write_text(json.dumps({'lastCaughtUpAt': previous, 'streams': {
                stream: {'directions': {'cn': observed, 'overseas': observed}}
                for stream in ('gallery', 'components', 'gallery-interactions', 'gallery-opens', 'gallery-activity')}}))
            peers.tick()
            state = peers.state()
            self.assertEqual(state['streams']['gallery']['directions']['cn']['status'], 'pending')
            self.assertNotEqual(state['status'], 'caught-up')
            self.assertEqual(state['lastCaughtUpAt'], previous)
        finally:
            peers.close()

    def test_failure_and_partial_progress_do_not_reset_lag(self):
        mode = ['fail']
        cursor = [0]
        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def respond(self, value):
                self.send_response(200)
                self.end_headers()
                self.wfile.write(json.dumps(value).encode())

            def do_GET(self):
                if mode[0] == 'fail':
                    self.send_response(503)
                    self.end_headers()
                elif self.path.endswith('/status'):
                    self.respond({'region': self.server.region, 'received': {'epoch': 'e', 'sequence': cursor[0]}})
                elif mode[0] == 'partial':
                    time.sleep(0.025)
                    payload = json.dumps({'origin': self.server.region, 'stream': self.path.split('/')[3], 'after': cursor[0], 'sequence': cursor[0]+1})
                    self.respond({'payload': payload, 'digest': hashlib.sha256(payload.encode()).hexdigest()})
                else:
                    self.respond({'event': None, 'region': self.server.region, 'epoch': 'e', 'sequence': cursor[0]})

            def do_POST(self):
                cursor[0] = json.loads(request_body(self)['payload'])['sequence']
                self.respond({'sequence': cursor[0]})

        peers = Peers(Handler)
        try:
            old = time.time()-300
            (peers.root/'state').write_text(json.dumps({'lastCaughtUpAt': old}))
            for phase in ['fail', 'partial', 'caught']:
                mode[0] = phase
                result = peers.tick()
                self.assertNotIn('test-peer-token', peers.output)
                state = peers.state()
                if phase == 'caught':
                    self.assertEqual(result.returncode, 0)
                    self.assertEqual(state['status'], 'caught-up')
                    self.assertGreater(state['lastCaughtUpAt'], old)
                else:
                    self.assertEqual(result.returncode, 1)
                    self.assertEqual(state['lastCaughtUpAt'], old)
                    self.assertEqual(state['health'], 'error')
                    if phase == 'partial':
                        self.assertGreater(cursor[0], 0)
                        self.assertGreater(state['lastObservedAt'], state['lastAttemptAt'] + .5)
        finally:
            peers.close()

    def test_one_failing_stream_does_not_stop_the_others(self):
        """Each stream keeps its own status; payloads cross gzipped and bounded."""
        cursors = {}
        exported = {('overseas', 'gallery'): 1, ('cn', 'ds-interactions'): 1, ('overseas', 'ds-opens'): 1}
        encodings = []
        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def respond(self, value, status=200, raw=None):
                body = raw if raw is not None else json.dumps(value).encode()
                compress = raw is None and 'gzip' in (self.headers.get('Accept-Encoding') or '')
                self.send_response(status)
                if compress or raw is not None:
                    self.send_header('Content-Encoding', 'gzip')
                self.end_headers()
                self.wfile.write(gzip.compress(body) if compress else body)

            def do_GET(self):
                region, stream = self.server.region, self.path.split('/')[3]
                after = cursors.get((region, stream), 0)
                if stream == 'bomb' and self.path.endswith('/status'):
                    # More than the 50 MiB response bound once inflated.
                    return self.respond(None, raw=gzip.compress(b' ' * (51 * 1024 * 1024)))
                if self.path.endswith('/status'):
                    return self.respond({'region': region, 'received': {'epoch': 'e', 'sequence': after}})
                after = int(self.path.split('after=')[1])
                if after < exported.get((region, stream), 0):
                    payload = json.dumps({'origin': region, 'stream': stream, 'after': after, 'sequence': after + 1})
                    return self.respond({'payload': payload, 'digest': hashlib.sha256(payload.encode()).hexdigest()})
                self.respond({'event': None, 'region': region, 'epoch': 'e', 'sequence': after})

            def do_POST(self):
                encodings.append(self.headers.get('Content-Encoding'))
                region, stream = self.server.region, self.path.split('/')[3]
                if stream == 'components':
                    return self.respond({'error': 'resource-schema-newer'}, 409)
                cursors[(region, stream)] = json.loads(request_body(self)['payload'])['sequence']
                self.respond({'sequence': cursors[(region, stream)]})

        peers = Peers(Handler, sources=['ds', 'bomb'])
        exported[('overseas', 'components')] = 1
        try:
            result = peers.tick('30')
            self.assertEqual(result.returncode, 1)
            self.assertNotIn('test-peer-token', peers.output)
            self.assertNotIn('"payload"', peers.output)
            state = peers.state()
            self.assertEqual((state['health'], state['reason'], state['status']), ('error', 'blocked', 'blocked'))
            streams = state['streams']
            # Timestamps supplement the existing per-direction result shape.
            for name, entry in streams.items():
                for target, direction in entry['directions'].items():
                    self.assertGreaterEqual(state['attemptedAt'][name][target], state['lastAttemptAt'])
                    observed = direction.pop('observedAt')
                    if name == 'bomb':
                        self.assertIsNone(observed)
                    else:
                        self.assertGreaterEqual(observed, state['lastAttemptAt'])
            self.assertEqual(set(streams), {'gallery', 'components', 'ds', 'bomb', 'gallery-interactions',
                                            'ds-interactions', 'bomb-interactions', 'gallery-opens', 'ds-opens', 'bomb-opens',
                                            'gallery-activity', 'ds-activity', 'bomb-activity'})
            self.assertEqual(streams['components'], {'status': 'blocked', 'reason': 'resource-schema-newer',
                                                     'cursor': {'cn': 0, 'overseas': 0},
                                                     'directions': {
                                                         'cn': {'status': 'blocked', 'reason': 'resource-schema-newer', 'cursor': 0},
                                                         'overseas': {'status': 'caught-up', 'reason': None, 'cursor': 0}}})
            self.assertEqual(streams['bomb']['status'], 'blocked')
            self.assertEqual(streams['bomb']['reason'], 'oversized-response')
            self.assertEqual(streams['gallery'], {'status': 'caught-up', 'reason': None,
                                                  'cursor': {'cn': 1, 'overseas': 0},
                                                  'directions': {
                                                      'cn': {'status': 'caught-up', 'reason': None, 'cursor': 1},
                                                      'overseas': {'status': 'caught-up', 'reason': None, 'cursor': 0}}})
            self.assertEqual(streams['ds-interactions']['cursor'], {'cn': 0, 'overseas': 1})
            self.assertEqual(streams['ds-opens']['cursor'], {'cn': 1, 'overseas': 0})
            for name in ['ds', 'gallery-interactions', 'ds-interactions', 'bomb-interactions']:
                self.assertEqual(streams[name]['status'], 'caught-up')
            self.assertEqual(state['transferred'], 3)
            self.assertEqual(set(encodings), {'gzip'})
        finally:
            peers.close()

    def test_timeouts_scale_with_payload_and_tick_budget(self):
        spec = importlib.util.spec_from_file_location('resource_sync_tick', SCRIPT)
        tick = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(tick)
        self.assertEqual(tick.request_timeout(0, 300), 15)
        self.assertEqual(tick.request_timeout(10 * 256 * 1024, 300), 25)
        self.assertEqual(tick.request_timeout(10 * 256 * 1024 + 1, 300), 26)
        self.assertEqual(tick.request_timeout(24 * 1024 * 1024 * 2, 300), 120)
        self.assertEqual(tick.request_timeout(24 * 1024 * 1024, 7.5), 7.5)

    def test_tick_budget_allows_240_seconds(self):
        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                region = self.server.region
                body = ({'region': region, 'received': None} if self.path.endswith('/status')
                        else {'event': None, 'region': region, 'epoch': 'e', 'sequence': 0})
                self.send_response(200)
                self.end_headers()
                self.wfile.write(json.dumps(body).encode())

        peers = Peers(Handler)
        try:
            self.assertEqual(peers.tick('240').returncode, 0)
            self.assertEqual(peers.state()['status'], 'caught-up')
            self.assertEqual(peers.tick('241').returncode, 2)
        finally:
            peers.close()


if __name__ == '__main__':
    unittest.main()
