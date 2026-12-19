"""Run the production resource pump with a virtual clock and isolated HTTP peers."""
import argparse
import gzip
import hashlib
import importlib.util
import io
import json
import math
import os
import pathlib
import sqlite3
import subprocess
import tempfile
import time
import types
import urllib.parse
from unittest.mock import patch


class Clock:
    """Advance to the next independent request completion."""
    now = 0

    def monotonic(self):
        return self.now

    def time(self):
        return 1700000000 + self.now

    def map(self, task, group):
        start = end = self.now
        answers = []
        for unit in group:
            self.now = start
            answers.append(task(unit))
            end = max(end, self.now)
        self.now = end
        return answers

    def wait(self, futures, return_when):
        self.now = max(self.now, min(f.end for f in futures))

    def submit(self, task, *args):
        start = self.now
        answer = task(*args)
        end = self.now
        self.now = start

        def join():
            self.now = max(self.now, end)
            return answer
        return types.SimpleNamespace(end=end, result=join, done=lambda: self.now >= end)


def response(value, batch):
    body = io.BytesIO(json.dumps(value).encode())
    body.headers = {'X-Canvas-Resource-Batch': '2'} if batch else {}
    return body


def pressure(resource):
    """Whole Linux guest stall counters. Missing evidence stays unknown."""
    try:
        values = pathlib.Path('/proc/pressure', resource).read_text().splitlines()
        full = next(line for line in values if line.startswith('full '))
        fields = dict(item.split('=') for item in full.split()[1:])
        return dict(full60Pct=float(fields['avg60']), totalUs=int(fields['total']))
    except (OSError, ValueError, KeyError, StopIteration):
        return None


def foreground(holds, confirmations=()):
    """Serialize foreground requests, producer pages and receiver commits.

    Latencies use profile costs. Sample guest PSI and real SQLite writes
    separately so the scheduler comparison is independent of host load.
    """
    before = {name: pressure(name) for name in ('io', 'memory')}
    folder = tempfile.TemporaryDirectory()
    database = sqlite3.connect(pathlib.Path(folder.name) / 'fixture.db')
    database.execute('PRAGMA journal_mode=WAL')
    database.execute('PRAGMA synchronous=NORMAL')
    database.executescript('CREATE TABLE gallery(id INTEGER PRIMARY KEY);'
                           'CREATE TABLE replica(id INTEGER PRIMARY KEY);'
                           'CREATE TABLE project(revision INTEGER PRIMARY KEY);')
    samples, waits, commits = [], [], []
    busy = reads = writes = execution = refused = published = 0
    received = 0
    events = [(i * 250, 1, i) for i in range(43200)]
    events.extend((at, 0, duration) for at, duration in holds)
    for seq, at in enumerate(confirmations):
        events.append((round(at * 1000), 2, seq))
    try:
        for arrival, foreground_request, value in sorted(events):
            start = max(arrival, busy)
            if foreground_request == 2:
                assert value == received and value < published
                with database:
                    database.execute('INSERT INTO replica VALUES (?)', (value,))
                received += 1
                busy = start + 2
                continue
            if not foreground_request:
                count = value // 10
                with database:
                    database.executemany('INSERT INTO gallery VALUES (?)',
                                         ((published + n,) for n in range(count)))
                published += count
                busy = start + value
                continue
            waits.append(start - arrival)
            if waits[-1] >= 5000:
                refused += 1
                continue
            if value % 4 == 0:
                start_ns = time.perf_counter_ns()
                with database:
                    database.execute('INSERT INTO project VALUES (?)', (value,))
                commits.append(time.perf_counter_ns() - start_ns)
                writes += 1
                runtime = 12
            else:
                assert database.execute('SELECT COUNT(*) FROM gallery').fetchone() == (published,)
                assert database.execute('SELECT COUNT(*) FROM replica').fetchone() == (received,)
                reads += 1
                runtime = 4
            busy = start + runtime
            execution += runtime
            samples.append(busy - arrival)
        assert database.execute('SELECT COUNT(*) FROM project').fetchone() == (writes,)
        assert published == received == (1800 if holds else 0)
    finally:
        database.close()
        folder.cleanup()
    measured = {}
    for name, first in before.items():
        last = pressure(name)
        measured[name] = (dict(full60Pct=last['full60Pct'], stallUs=last['totalUs']-first['totalUs'])
                          if first and last else None)
    commits.sort()
    measured['sqliteWriteP99Us'] = round(commits[math.ceil(len(commits)*.99)-1]/1000, 2)
    samples.sort()
    return dict(reads=reads, writes=writes, runtimeMs=execution, maxQueueMs=max(waits), measured=measured,
                refused=refused,
                latencyMs=[samples[math.ceil(len(samples)*p)-1] for p in (.5, .95, .99)])


class Fixture:
    def __init__(self, clock, rtt, mode):
        self.clock = clock
        self.rtt = rtt
        self.mode = mode
        self.inputs = 0
        self.visible = []
        self.confirmed = []
        self.queue = []
        self.peer_seconds = 0

    def open(self, request, timeout):
        url = urllib.parse.urlsplit(request.full_url)
        stream, op = url.path.split('/')[-2:]
        remote = url.hostname == 'remote'
        region = 'overseas' if remote else 'cn'
        delay = self.rtt if remote else .01
        single = self.mode.startswith('large') and stream == 'gallery' and remote and op == 'changes' and not self.visible
        negotiated = request.get_header('X-canvas-resource-batch') == '2'
        if single and not negotiated:
            delay = 61
        if self.mode == 'stall' and stream == 'data0':
            delay = 300
        self.clock.now += min(timeout, delay)
        if remote:
            self.peer_seconds += min(timeout, delay)
        if delay > timeout:
            raise TimeoutError()
        batch = stream == 'gallery'
        if op == 'status':
            if self.mode == 'unknown' and batch and not remote:
                return response(dict(region=region), batch)
            cursor = len(self.visible) if batch and not remote else 0
            reply = response(dict(region=region, received=dict(epoch='e', sequence=cursor)), batch)
            if self.mode in ('pressure', 'large-pressure'):
                reply.headers['X-Canvas-Foreground-Wait-Ms'] = '250'
            return reply
        if request.data:
            receipts = []
            body = json.loads(gzip.decompress(request.data))
            for item in body if isinstance(body, list) else [body]:
                event = json.loads(item['payload'])
                assert not remote and batch and event['after'] == len(self.visible)
                seq = event['sequence']
                assert seq == len(self.visible) + 1 and seq <= self.inputs
                self.visible.append(event['value'])
                self.confirmed.append(self.clock.now)
                receipts.append(dict(sequence=seq, appliedThrough=seq, duplicate=False,
                                     receipt=dict(origin='overseas', stream=stream, epoch='e',
                                                  sequence=seq, digest=item['digest'])))
            return response(dict(receipts=receipts), True) if negotiated else response(receipts[0], False)
        if not batch:
            return response(dict(region=region, event=None, epoch='e', sequence=0), False)
        after = int(url.query.split('=')[1])
        head = self.inputs if remote else 0
        if single and negotiated:
            return response(dict(region=region, epoch='e', after=after, head=head, pending=1,
                                 envelopes=[], useSingle=True), True)
        envelopes = []
        for i in range(after, min(head, after + 8)):
            payload = json.dumps(dict(origin=region, stream=stream, after=i, sequence=i+1,
                                      epoch='e', value=f'publication-{i}'))
            envelopes.append(dict(payload=payload, digest=hashlib.sha256(payload.encode()).hexdigest()))
        if single:
            return response(envelopes[0], False)
        return response(dict(region=region, epoch='e', after=after, head=head, pending=head-after,
                             envelopes=envelopes, useSingle=False), True)


def budgets():
    """Evaluate the shipped policy for all inputs below its saturation cap."""
    policy = pathlib.Path(__file__).resolve().parents[3] / 'worker/publication-budget.ts'
    code = """
    import {publicationBudget} from './publication-budget.ts';
    const grid = Array.from({length:65}, (_,pending) =>
      Array.from({length:65}, (_,confirmed) => publicationBudget(pending, confirmed, 0)));
    console.log(JSON.stringify(grid));
    """
    return json.loads(subprocess.check_output([os.getenv('NODE', 'node'), '--input-type=module', '-e', code],
                                              cwd=policy.parent))


def run(path, datasets, rtt, mode, baseline=False):
    spec = importlib.util.spec_from_file_location('pump', path)
    pump = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(pump)
    clock = Clock()
    peers = Fixture(clock, rtt, mode)
    holds = []
    next_refresh = 0
    deferred = []
    grid = budgets() if mode == 'periodic' and not baseline else None
    pump.time = clock
    state = {}
    passes = lag = stale = 0
    if mode in ('saturated', 'stall', 'pressure', 'unknown'):
        peers.inputs = 100000
    if mode.startswith('large'):
        peers.inputs = 1
    with tempfile.TemporaryDirectory() as tmp, patch.object(
            pump.urllib.request, 'build_opener', return_value=peers), patch.object(
            pump.concurrent.futures.ThreadPoolExecutor, 'map', lambda _, f, group: clock.map(f, group)), patch.object(
            pump.concurrent.futures, 'wait', clock.wait), patch.object(
            pump.concurrent.futures.ThreadPoolExecutor, 'submit', lambda _, f, *a: clock.submit(f, *a)):
        root = pathlib.Path(tmp)
        (root/'token').write_text('fixture')
        args = types.SimpleNamespace(config=root/'config', sources=root/'sources', max_seconds=70)
        inventory = pathlib.Path(__file__).resolve().parents[3] / 'config/gallery-sources.json'
        registry = json.loads(inventory.read_text(encoding='utf-8'))
        registry['sources'] = [dict(key=f'data{i}') for i in range(datasets)]
        args.sources.write_text(json.dumps(registry))
        args.config.write_text(json.dumps(dict(localOrigin='https://local', peerOrigin='https://remote',
                                               peerTokenFile=str(root/'token'), localTokenFile=str(root/'token'))))
        while True:
            if mode == 'periodic':
                if clock.now >= next_refresh and peers.inputs < 1800:
                    eligible = min(1800, (1 + next_refresh // 300) * 50)
                    # The timer can fall inside a pass. Only use receipts
                    # already durable at that instant, never the later reply.
                    through = sum(t <= next_refresh for t in peers.confirmed)
                    recent = sum(next_refresh-300 < t <= next_refresh for t in peers.confirmed)
                    quota = grid[min(64, peers.inputs-through)][min(64, recent)] if grid else 50
                    count = min(50, quota, eligible-peers.inputs)
                    peers.inputs += count
                    deferred.append(eligible-peers.inputs)
                    page = 8 if grid else 50
                    for offset in range(0, count, page):
                        holds.append((next_refresh*1000 + offset//page*(page*10+20), min(page,count-offset)*10))
                    next_refresh += 300
            state = pump.run(args, state)
            if mode == 'large-pressure' and passes == 1:
                # Only the remaining seven seconds may admit other requests.
                starts = [at for name, targets in state['attemptedAt'].items()
                          if name != 'gallery' for at in targets.values()]
                assert starts and min(starts) >= peers.confirmed[0] + 1700000000
            passes += 1
            lag += int(state['status'] != 'caught-up')
            stale += sum(d['reason'] == 'stale-observation' for s in state['streams'].values()
                         for d in s['directions'].values())
            peers.queue.append(peers.inputs - len(peers.visible))
            if mode == 'periodic':
                if len(peers.visible) == 1800 and clock.now >= 10800:
                    break
                assert clock.now < 172800
            elif passes == 27:
                break
            clock.now += 15
    assert peers.visible == [f'publication-{i}' for i in range(len(peers.visible))]
    result = dict(mode=mode, directions=2*len(state['streams']), rtt=rtt, passes=passes,
                  incomplete=lag, stale=stale, confirmed=len(peers.visible),
                  perMinute=round(60*len(peers.visible)/clock.now, 2),
                  peerSeconds=round(peers.peer_seconds, 2))
    if mode == 'periodic':
        result.update(maxDeferred=max(deferred), deferredAtEnd=deferred[-1],
                      queueByHour=[sum(t > hour*3600 for t in peers.confirmed[:hour*600]) for hour in (1,2,3)],
                      foreground=foreground(holds, peers.confirmed), longestHoldMs=max(d for _, d in holds),
                      maxPending=max(peers.queue), finalPending=peers.queue[-1],
                      drainSeconds=round(peers.confirmed[-1]-10500, 2), coalesced=0)
    if mode == 'stall':
        result.update(stalled=state['streams']['data0']['status'])
    if mode == 'unknown':
        result.update(gallery=state['streams']['gallery']['status'], unknown=state['evidence']['unknown'])
    return result


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--runner', type=pathlib.Path,
                        default=pathlib.Path(__file__).with_name('resource-sync-tick.py'))
    parser.add_argument('--baseline', action='store_true', help='Use the original unpaced producer')
    args = parser.parse_args()
    print(json.dumps(dict(profile=dict(localMs=10, storage='temporary SQLite WAL',
                                       receiverRowMs=2, pageRowMs=10, pageGapMs=20),
                          noMaintenance=foreground([]))))
    for profile in [(5, 2, 'empty'), (6, 2, 'empty'), (6, 2, 'stall'),
                    (5, 2, 'saturated'), (6, 4, 'saturated'), (5, 2, 'periodic'), (6, 4, 'periodic')]:
        print(json.dumps(run(args.runner, *profile, baseline=args.baseline)))
