#!/usr/bin/env python3
"""Deliver bounded origin-owned publication snapshots in both directions."""
import argparse
import concurrent.futures
import gzip
import hashlib
import http.client
import json
import math
import os
import pathlib
import re
import runpy
import time
import threading
import urllib.error
import urllib.parse
import urllib.request
import zlib

MAX_RESPONSE = 50 * 1024 * 1024
BATCH_BYTES = 4 * 1024 * 1024
BATCH_LIMIT = 8
MAX_BATCH_WORKERS = 3
BATCH_HEADER = 'X-Canvas-Resource-Batch'
BATCH_VERSION = '2'
TOKEN = re.compile(r'^[a-z0-9-]{1,64}$')
RANK = {'blocked': 4, 'retry': 3, 'pending': 2, 'sent': 1, 'caught-up': 0}
MAX_OBSERVATION_AGE = 120
REGIONAL_USER_AGENT = 'Analog-Canvas-Regional/1 (+https://analog-canvas.tokenzhang.com)'
CARD_ENTRY = re.compile(r'^[A-Za-z0-9_-]{3,64}$')
CARD_DIGEST = re.compile(r'^[a-f0-9]{64}$')


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


class Blocked(Exception):
    """A refusal the next attempt would repeat; the stream waits for repair."""

    def __init__(self, reason):
        super().__init__(reason)
        self.reason = reason if TOKEN.match(reason) else 'invalid-response'


class Retry(Exception):
    """A transient fault; the stream is retried on the next tick."""


class BatchUnavailable(Exception):
    """A peer did not negotiate batch transport over the changes route."""


def endpoint(value):
    parsed = urllib.parse.urlsplit(value)
    if parsed.username or parsed.password or parsed.query or parsed.fragment or parsed.path not in ['', '/']:
        raise ValueError('invalid origin')
    if not (parsed.scheme == 'https' or (parsed.scheme == 'http' and parsed.hostname == '127.0.0.1')):
        raise ValueError('HTTPS required outside loopback')
    return value.rstrip('/')


def request_timeout(payload_bytes, remaining, cap=120):
    """15 s plus 1 s per 256 KiB of payload, capped and bounded by the tick deadline."""
    return min(15 + math.ceil(payload_bytes / (256 * 1024)), cap, remaining)


def write_monitor(path, value):
    tmp = path.with_suffix('.next')
    with tmp.open('w', encoding='utf-8') as output:
        os.chmod(tmp, 0o600)
        json.dump(value, output)
    os.replace(tmp, path)


def read_body(response, until, limit=MAX_RESPONSE):
    """Read a bounded, possibly gzip-encoded body before the request deadline."""
    encoding = (response.headers.get('Content-Encoding') or 'identity').strip().lower()
    if encoding not in ('identity', 'gzip'):
        raise Blocked('unsupported-encoding')
    inflater = zlib.decompressobj(16 + zlib.MAX_WBITS) if encoding == 'gzip' else None
    body = bytearray()
    while True:
        if time.monotonic() > until:
            raise Retry('request-deadline')
        chunk = response.read1(min(256 * 1024, limit + 1))
        if not chunk:
            break
        body += inflater.decompress(chunk, limit + 1 - len(body)) if inflater else chunk
        if len(body) > limit or (inflater and inflater.unconsumed_tail):
            raise Blocked('oversized-response')
    if inflater:
        body += inflater.flush(limit + 1 - len(body))
        if len(body) > limit:
            raise Blocked('oversized-response')
    return bytes(body)


def refusal(error):
    """The peer's typed refusal token, never its payload."""
    try:
        raw = error.read(8192)
        if raw[:2] == b'\x1f\x8b':
            raw = gzip.decompress(raw)[:8192]
        reason = json.loads(raw).get('error')
        if isinstance(reason, str) and TOKEN.match(reason):
            return reason
    except (OSError, ValueError, AttributeError, EOFError, zlib.error):
        pass
    return 'http-' + str(error.code)


def copy_gallery_cards(opener, sides, stream, tick_deadline, pressure):
    """Carry checked public selections without making any inference requests."""
    local_origin, local_token = sides[0]
    peer_origin = sides[1][0]
    deadline = min(tick_deadline, time.monotonic() + 12)
    peer_headers = {'User-Agent': REGIONAL_USER_AGENT}
    local_headers = {**peer_headers, 'Authorization': 'Bearer ' + local_token,
                     'Content-Type': 'application/json'}

    def request(url, data=None, local=False):
        remaining = deadline - time.monotonic() - (0 if local else .5)
        if remaining <= 0:
            return {}
        timeout = min(2, remaining)
        until = time.monotonic() + timeout
        try:
            encoded = (json.dumps(data, ensure_ascii=False).encode('utf-8', 'backslashreplace')
                       if data is not None else None)
            outbound = urllib.request.Request(url, data=encoded,
                                              headers=local_headers if local else peer_headers)
            with opener.open(outbound, timeout=timeout) as response:
                value = json.loads(read_body(response, until, limit=16 * 1024))
                return value if isinstance(value, dict) else {}
        except (OSError, ValueError, http.client.HTTPException, Blocked, Retry, zlib.error):
            return {}

    def deliver(job):
        if not isinstance(job, dict) or time.monotonic() + .5 >= deadline:
            return 0
        entry_id, digest = job.get('entryId'), job.get('digest')
        if not (isinstance(entry_id, str) and CARD_ENTRY.fullmatch(entry_id)
                and isinstance(digest, str) and CARD_DIGEST.fullmatch(digest)):
            return 0
        key = {'entryId': entry_id, 'digest': digest}
        selection = request(peer_origin + '/api/resource-actions/card-summary?' + urllib.parse.urlencode(key))
        receipt = request(local_origin + '/api/resource-sync/' + stream + '/changes?card-jobs=1',
                          {**key, 'selection': selection if isinstance(selection.get('readings'), list) else None},
                          local=True)
        return int(receipt.get('saved') is True)

    batch = request(local_origin + '/api/resource-sync/' + stream + '/status?card-jobs=1', local=True)
    jobs = batch.get('jobs')
    if not isinstance(jobs, list):
        return 0
    with concurrent.futures.ThreadPoolExecutor(max_workers=1 if pressure.is_set() else 6) as pool:
        return sum(pool.map(deliver, jobs[:48]))


def run(args, previous):
    config = json.loads(pathlib.Path(args.config).read_text(encoding='utf-8'))
    registry = json.loads(pathlib.Path(args.sources).read_text(encoding='utf-8'))
    stores = ['gallery'] + [s['key'] for s in registry['sources']]
    inventory = registry['replication']
    families = inventory['families']
    expected = {'publications': ('', 2), 'components': ('', 2), 'interactions': ('-interactions', 2),
                'opens': ('-opens', 1), 'activity': ('-activity', 1)}
    if (inventory['observe'] != 'status-both-directions' or not inventory['retry'] or not inventory['recovery']
            or {f['name'] for f in families} != set(expected) or len(families) != len(expected)):
        raise ValueError('incomplete replication coverage')
    streams = ['gallery', 'components'] + stores[1:]
    versions = {}
    for family in families:
        suffix, version = expected[family['name']]
        if (family['suffix'] != suffix or family['reader'] != version or family['writer'] != version
                or not all(family[k] for k in ('fields', 'owner', 'bootstrap', 'deletion'))):
            raise ValueError('incompatible replication family')
        names = ['components'] if family['name'] == 'components' else [store + suffix for store in stores]
        versions.update(dict.fromkeys(names, str(version)))
        if suffix:
            streams.extend(names)
    if len(set(streams)) != len(streams) or any(s.endswith(('-interactions', '-opens', '-activity')) for s in stores):
        raise ValueError('ambiguous resource stream')
    sides = [(endpoint(config[k + 'Origin']), pathlib.Path(config[k + 'TokenFile']).read_text().strip())
             for k in ['local', 'peer']]
    if sides[0][0] == sides[1][0] or any(not token or '\n' in token or '\r' in token for _, token in sides):
        raise ValueError('invalid peer configuration')
    if any(not s.replace('-', '').isalnum() for s in streams):
        raise ValueError('invalid stream')
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    started_at = time.monotonic()
    deadline = started_at + args.max_seconds
    card_pulls = {}
    batch_targets = set()
    old_sources = set()
    old_targets = set()
    publication_capacity = {}
    transferred = {}
    turn_clock = threading.local()
    pressure = threading.Event()
    # Production replication goes directly to workerd. Sample the separate
    # entrance without ever passing it either peer's credentials.
    if getattr(args, 'entrance_port', None):
        probe = runpy.run_path(str(pathlib.Path(__file__).with_name('scheduled-tick.py')))['foreground_busy']
        if probe(opener, args.entrance_port):
            pressure.set()
    card_pool = concurrent.futures.ThreadPoolExecutor(max_workers=1 if pressure.is_set() else 2)
    waits = [[], []]
    slowest = [None, None]
    timing_lock = threading.Lock()

    def record_delivery(stream, target, count=1):
        key = (stream, target)
        transferred[key] = transferred.get(key, 0) + count

    def call(side, stream, operation, body=None, query='', batch=False):
        origin, token = sides[side]
        headers = {'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json',
                   'Accept-Encoding': 'gzip', 'User-Agent': REGIONAL_USER_AGENT}
        if batch:
            headers[BATCH_HEADER] = BATCH_VERSION
        remaining = min(turn_clock.until, deadline) - time.monotonic()
        if remaining <= 0:
            raise Retry('request-deadline')
        data = None
        if body is not None:
            encoded = json.dumps(body, ensure_ascii=False, separators=(',', ':')).encode()
            data = gzip.compress(encoded)
            headers['Content-Encoding'] = 'gzip'
            timeout = request_timeout(len(encoded), remaining)
        elif operation == 'changes':
            # Bound even a download whose size is unknown.
            timeout = min(120, remaining)
        else:
            timeout = request_timeout(0, remaining)
        request = urllib.request.Request(origin + '/api/resource-sync/' + stream + '/' + operation + query,
                                         data=data, headers=headers)
        try:
            started = time.monotonic()
            until = min(started + timeout, turn_clock.until, deadline)
            with opener.open(request, timeout=timeout) as response:
                # Legacy peers omit the header. An explicit mismatch must never look healthy.
                if response.headers.get('X-Canvas-Resource-Version', versions[stream]) != versions[stream]:
                    raise Blocked('resource-version-unsupported')
                if batch and response.headers.get(BATCH_HEADER) != BATCH_VERSION:
                    raise BatchUnavailable()
                raw = read_body(response, until,
                                limit=BATCH_BYTES if batch else MAX_RESPONSE)
                if operation == 'status':
                    if ((side == 0 and time.monotonic() - started >= .25)
                            or response.headers.get('X-Canvas-Foreground-Wait-Ms') in ('50', '250')):
                        pressure.set()
                    if response.headers.get(BATCH_HEADER) == BATCH_VERSION:
                        batch_targets.add((side, stream))
                    else:
                        batch_targets.discard((side, stream))
                if (side == 0 and operation == 'status' and stream in stores and stream not in card_pulls
                        and response.headers.get('X-Canvas-Gallery-Card-Jobs') == '1'):
                    card_pulls[stream] = card_pool.submit(copy_gallery_cards, opener, sides, stream, deadline, pressure)
        except urllib.error.HTTPError as error:
            if error.code >= 500 or error.code == 429:
                raise Retry('http-' + str(error.code))
            reason = refusal(error)
            if (batch and error.headers.get(BATCH_HEADER) != BATCH_VERSION
                    and reason in ('not-found', 'http-404', 'invalid-resource-envelope')):
                raise BatchUnavailable() from error
            raise Blocked(reason)
        except (OSError, http.client.HTTPException):
            raise Retry('transport')
        except zlib.error as error:
            raise Blocked('invalid-response') from error
        finally:
            seconds = time.monotonic() - started
            with timing_lock:
                waits[side].append(seconds)
                if slowest[side] is None or seconds > slowest[side]['seconds']:
                    slowest[side] = dict(stream=stream, operation=operation,
                                         method=request.get_method(), seconds=round(seconds, 3))
        try:
            return json.loads(raw)
        except ValueError:
            raise Blocked('invalid-response')

    def exact_receipt(item, event, result):
        expected = event['sequence']
        epoch = event.get('epoch')
        sequence = result.get('sequence')
        receipt = {'origin': event['origin'], 'stream': event['stream'], 'epoch': epoch,
                   'sequence': expected, 'digest': item['digest']}
        applied = result.get('appliedThrough')
        actual = result['receipt']
        if (not isinstance(epoch, str) or type(sequence) is not int or sequence != expected
                or not isinstance(actual, dict) or type(actual.get('sequence')) is not int
                or actual != receipt or type(applied) is not int or applied < expected):
            raise Blocked('invalid-durable-receipt')
        return applied

    def snapshot_event(item, origin, stream, after):
        payload = item.get('payload')
        if not isinstance(payload, str) or hashlib.sha256(payload.encode()).hexdigest() != item.get('digest'):
            raise Blocked('peer-integrity-failure')
        event = json.loads(payload)
        if event.get('origin') != origin or event.get('stream') != stream or event.get('after') != after:
            raise Blocked('peer-identity-mismatch')
        if type(event.get('sequence')) is not int or event['sequence'] <= after:
            raise Blocked('invalid-peer-cursor')
        return event

    def deliver_batch(stream, source, target, after, received, state):
        started = time.monotonic()
        try:
            page = call(source, stream, 'changes', query='?after=' + str(after), batch=True)
        except BatchUnavailable:
            old_sources.add((source, stream))
            return None
        source_region = 'cn' if source == 0 else 'overseas'
        target_region = 'cn' if target == 0 else 'overseas'
        epoch, head, pending = page.get('epoch'), page.get('head'), page.get('pending')
        envelopes, use_single = page.get('envelopes'), page.get('useSingle')
        if (page.get('region') != source_region or type(page.get('after')) is not int
                or page['after'] != after or not isinstance(epoch, str)
                or type(head) is not int or head < after
                or type(pending) is not int or pending < 0
                or not isinstance(envelopes, list) or len(envelopes) > min(pending, BATCH_LIMIT)
                or type(use_single) is not bool or use_single != (pending > 0 and not envelopes)):
            raise Blocked('invalid-resource-batch')
        if received is not None and received.get('epoch') != epoch:
            raise Blocked('source-epoch-changed')
        if not pending and head != after:
            raise Blocked('source-tail-mismatch')
        cursor = after
        events = []
        for item in envelopes:
            event = snapshot_event(item, source_region, stream, cursor)
            cursor = event['sequence']
            if event.get('epoch') != epoch or cursor > head:
                raise Blocked('invalid-resource-batch-chain')
            events.append(event)

        now = time.time()
        observations = publication_capacity.setdefault(stream, {})
        stats = observations.get(target_region)
        if stats is None:
            old = previous.get('publicationCapacity', {}).get(stream, {}).get(target_region, {})
            old_at, old_since = old.get('observedAt'), old.get('pendingSince')
            since = (old_since if type(old_at) in (int, float) and type(old_since) in (int, float)
                     and 0 <= old_since <= old_at <= now and now - old_at <= MAX_OBSERVATION_AGE else now)
            stats = {'pendingSince': since, 'confirmed': 0, 'sourceSeconds': 0.0, 'receiverSeconds': 0.0}
            observations[target_region] = stats
        stats.update(pending=pending, head=head, observedAt=now,
                     pendingSince=(stats['pendingSince'] or now) if pending else None)
        stats['sourceSeconds'] += round(time.monotonic() - started, 3)
        if use_single:
            return None
        if not events:
            return 'caught-up', after

        # A fresh page invalidates cached catch-up before any POST.
        state.update(status='pending', reason=None, cursor=after, observedAt=now)
        started = time.monotonic()
        try:
            answer = call(target, stream, 'changes', envelopes, batch=True)
        except BatchUnavailable:
            old_targets.add((target, stream))
            raise
        finally:
            stats['receiverSeconds'] += round(time.monotonic() - started, 3)
        receipts, failure = answer.get('receipts'), answer.get('failure')
        if (not isinstance(receipts, list) or not receipts or len(receipts) > len(events)
                or (len(receipts) == len(events)) != (failure is None)):
            raise Blocked('invalid-durable-batch')
        applied = after
        for item, event, receipt in zip(envelopes, events, receipts):
            applied = max(applied, exact_receipt(item, event, receipt))
        record_delivery(stream, target, len(receipts))
        stats['confirmed'] += sum(not item.get('duplicate', False) for item in receipts)
        stats['pending'] = max(0, pending - len(receipts))
        state['cursor'] = applied
        if failure is not None:
            code, reason = failure.get('status'), failure.get('error')
            if type(code) is not int or not 400 <= code < 600 or not isinstance(reason, str) or not TOKEN.fullmatch(reason):
                raise Blocked('invalid-durable-batch')
            if code >= 500 or code == 429:
                raise Retry(reason)
            raise Blocked(reason)
        return 'sent', applied

    def receiver_position(target, stream):
        current = call(target, stream, 'status')
        target_region = 'cn' if target == 0 else 'overseas'
        if current.get('region') != target_region:
            raise Blocked('peer-identity-mismatch')
        if 'received' not in current:
            raise Blocked('invalid-peer-cursor')
        received = current['received']
        if received is not None and (not isinstance(received, dict)
                                     or not isinstance(received.get('epoch'), str)
                                     or not received['epoch']):
            raise Blocked('invalid-peer-cursor')
        after = 0 if received is None else received.get('sequence')
        if type(after) is not int or after < 0:
            raise Blocked('invalid-peer-cursor')
        return target_region, received, after

    def step(stream, source, target, state):
        """Return progress after a bounded delivery from the receiver's durable cursor."""
        target_region, received, after = receiver_position(target, stream)
        if batches((stream, source, target)):
            try:
                result = deliver_batch(stream, source, target, after, received, state)
                if result is not None:
                    return result
            except BatchUnavailable:
                # Read durable progress again before falling back from delivery.
                target_region, received, after = receiver_position(target, stream)
        # Only the single transport can borrow a full tick on retry.
        turn_clock.single = True
        if turn_clock.extended:
            turn_clock.until = deadline
        item = call(source, stream, 'changes', query='?after=' + str(after))
        expected_origin = 'cn' if source == 0 else 'overseas'
        if item.get('event', 'absent') is None:
            if item.get('region') != expected_origin or item.get('sequence') != after:
                raise Blocked('source-tail-mismatch')
            if received is not None and received.get('epoch') != item.get('epoch'):
                raise Blocked('source-epoch-changed')
            return 'caught-up', after
        event = snapshot_event(item, expected_origin, stream, after)
        if received and 'epoch' in event and received.get('epoch') != event['epoch']:
            raise Blocked('source-epoch-changed')
        # A validated new event disproves cached catch-up even if its write
        # later runs out of tick budget or commits without a received reply.
        state.update(status='pending', reason=None, cursor=after, observedAt=time.time())
        result = call(target, stream, 'changes', item)
        if 'receipt' in result:
            applied = exact_receipt(item, event, result)
            record_delivery(stream, target)
            return 'sent', applied
        sequence = result.get('sequence')
        if type(sequence) is not int:
            raise Blocked('invalid-durable-receipt')
        expected = event['sequence']
        epoch = event.get('epoch')
        if sequence == expected:
            record_delivery(stream, target)
            return 'sent', sequence
        # Older receivers return their latest cursor for a verified duplicate.
        if result.get('duplicate') is True and sequence > expected and isinstance(epoch, str):
            observed = call(target, stream, 'status')
            received = observed.get('received')
            if (observed.get('region') == target_region and isinstance(received, dict)
                    and received.get('epoch') == epoch and type(received.get('sequence')) is int
                    and received['sequence'] >= sequence):
                record_delivery(stream, target)
                return 'sent', received['sequence']
        raise Blocked('invalid-durable-receipt')

    # One failing stream never stops the others: each direction is retried
    # round-robin until it is caught up, refused or the tick ends.
    units = {(stream, source, 1 - source): {'status': 'pending', 'reason': None, 'cursor': None, 'observedAt': None}
             for stream in streams for source in (1, 0)}
    now = time.time()
    for (stream, source, target), state in units.items():
        saved = previous.get('streams', {}).get(stream, {}).get('directions', {}).get(
            'cn' if target == 0 else 'overseas', {})
        observed = saved.get('observedAt')
        cursor = saved.get('cursor')
        reason = saved.get('reason')
        if (saved.get('status') in RANK
                and ((type(observed) in (int, float) and 0 <= observed <= now)
                     or (observed is None and saved['status'] in ('blocked', 'retry')))
                and (cursor is None or (type(cursor) is int and cursor >= 0))
                and (reason is None or (isinstance(reason, str) and TOKEN.fullmatch(reason)))):
            state.update(status=saved['status'], reason=reason, cursor=cursor, observedAt=observed)
    # This pointer only schedules work. step() always reads the actual receiver's
    # durable cursor, including after a lost POST reply or an old monitor restore.
    order = list(units)
    saved_next = previous.get('nextUnit', {})
    start = next((i for i, (stream, source, _) in enumerate(order)
                  if saved_next == {'stream': stream, 'source': source}), 0)
    active = order[start:] + order[:start]
    # Rotate by attempts, never by cursor. A full-tick stall must yield
    # even when it has no prior observation.
    visited = set()
    next_unit = active[0]

    def store_of(unit):
        stream = unit[0]
        if stream in stores:
            return stream
        return stream.rsplit('-', 1)[0]

    budget_exhausted = False
    attempts = 0
    attempted_at = {}
    large_retries = []

    def attempt(unit, extended=False):
        state = units[unit]
        turn_clock.until = time.monotonic() + 30
        turn_clock.single = False
        turn_clock.extended = extended
        attempted_at.setdefault(unit[0], {})['cn' if unit[2] == 0 else 'overseas'] = time.time()
        try:
            state['status'], state['cursor'] = step(*unit, state)
            state['reason'] = None
            state['observedAt'] = time.time()
        except Blocked as error:
            state.update(status='blocked', reason=error.reason)
        except Retry as error:
            if (turn_clock.single and not extended and turn_clock.until <= deadline
                    and str(error) in ('transport', 'request-deadline')
                    and time.monotonic() >= turn_clock.until - .1):
                large_retries.append(unit)
            if str(error) in ('transport', 'tick-deadline', 'request-deadline') and time.monotonic() >= deadline:
                # A tick ending does not renew the prior observation.
                return False
            state.update(status='retry', reason=str(error))
        except (ValueError, TypeError, KeyError, AttributeError):
            state.update(status='blocked', reason='invalid-response')
        return True

    def batches(unit):
        stream, source, target = unit
        return ((target, stream) in batch_targets and (target, stream) not in old_targets
                and (source, stream) not in old_sources)

    with concurrent.futures.ThreadPoolExecutor(max_workers=MAX_BATCH_WORKERS) as pool:
        # A previous slow single gets a dedicated lane from the start of
        # this tick. Its siblings yield, but two other stores need not join
        # that long transfer. This hint never supplies a delivery cursor.
        hint = previous.get('slowSingle')
        slow = next((u for u in active if hint == {'stream': u[0], 'source': u[1]}), None)
        if slow:
            siblings = [u for u in active if u != slow and store_of(u) == store_of(slow)]
            active = [u for u in active if store_of(u) != store_of(slow)]
            visited.add(slow)
            transfer = pool.submit(attempt, slow, True)
        available = MAX_BATCH_WORKERS - int(slow is not None)
        while (active or slow) and time.monotonic() < deadline:
            turn = list(active)
            busy = []
            groups = 0
            running = {}
            interrupted = None
            while turn or slow or running:
                if slow and (transfer.done() or not turn or pressure.is_set()):
                    if not transfer.result():
                        interrupted = slow
                    elif units[slow]['status'] in ('caught-up', 'sent'):
                        active.extend(siblings)
                        turn.extend(siblings)
                    slow = None
                    available = MAX_BATCH_WORKERS

                # Refill free lanes without waiting for an unrelated store's timeout.
                # Drain existing work before switching to foreground single-lane mode.
                lanes = 1 if pressure.is_set() else available
                names = {store_of(u) for u in running}
                if (turn and not interrupted and time.monotonic() < deadline
                        and len(running) < lanes):
                    if lanes - len(running) > 1 and groups % 2 == 1 and len(busy) == 1:
                        extra = busy[0]
                        if store_of(extra) not in names and store_of(extra) != store_of(turn[0]):
                            turn.insert(1, busy.pop())
                    groups += 1
                    for candidate in list(turn):
                        name = store_of(candidate)
                        if name not in names:
                            names.add(name)
                            turn.remove(candidate)
                            visited.add(candidate)
                            running[candidate] = pool.submit(attempt, candidate)
                            if len(running) == lanes:
                                break
                if not running:
                    break
                concurrent.futures.wait(running.values(), return_when=concurrent.futures.FIRST_COMPLETED)
                for member, future in list(running.items()):
                    if not future.done():
                        continue
                    del running[member]
                    next_unit = order[(order.index(member) + 1) % len(order)]
                    if not future.result():
                        interrupted = interrupted or member
                        continue
                    attempts += 1
                    if units[member]['reason'] in ('transport', 'request-deadline'):
                        # No more waits on this store this tick. Retain all
                        # sibling observations, including any prior refusal.
                        turn = [u for u in turn if store_of(u) != store_of(member)]
                        active = [u for u in active if u == member or store_of(u) != store_of(member)]
                        busy = [u for u in busy if store_of(u) != store_of(member)]
                    if units[member]['status'] != 'sent':
                        active.remove(member)
                    elif not pressure.is_set():
                        busy.append(member)
            if interrupted:
                budget_exhausted = True
                if attempts:
                    next_unit = interrupted
            if budget_exhausted:
                break
        if slow and not transfer.result():
            budget_exhausted = True
    retry = next((u for u in order[start:] + order[:start] if u in large_retries), None)
    next_unit = next((u for u in order[start:] + order[:start] if u not in visited), next_unit)
    copied = 0
    for pull in card_pulls.values():
        try:
            copied += pull.result(timeout=max(0, deadline - time.monotonic()))
        except (OSError, ValueError, http.client.HTTPException, Blocked, Retry, zlib.error):
            continue
    card_pool.shutdown(wait=False, cancel_futures=True)
    report = {}
    finished = time.time()
    for state in units.values():
        if (state['status'] in ('caught-up', 'sent')
                and finished - state['observedAt'] > MAX_OBSERVATION_AGE):
            state.update(status='pending', reason='stale-observation')
    for stream in streams:
        directions = [(units[(stream, source, 1 - source)], 'cn' if source == 1 else 'overseas') for source in (1, 0)]
        worst = max((state for state, _ in directions), key=lambda state: RANK[state['status']])
        report[stream] = {'status': worst['status'], 'reason': worst['reason'],
                          'cursor': {target: state['cursor'] for state, target in directions},
                          'directions': {target: state for state, target in directions}}
    statuses = {entry['status'] for entry in report.values()}
    overall = ('caught-up' if statuses == {'caught-up'} else 'blocked' if 'blocked' in statuses
               else 'retry' if 'retry' in statuses else 'sent')
    elapsed = time.monotonic() - started_at
    for observations in publication_capacity.values():
        for stats in observations.values():
            since = stats['pendingSince']
            stats['observedBacklogAgeSeconds'] = round(finished - since) if since is not None else 0
            if stats['confirmed'] and stats['pending']:
                stats['estimatedActiveDrainSeconds'] = math.ceil(stats['pending'] * elapsed / stats['confirmed'])
    evidence = {
        'throttled': pressure.is_set(),
        'slowestPeerRequest': slowest[1],
        'slowestLocalRequest': slowest[0],
        'localRequestSeconds': round(sum(waits[0]), 3),
        'peerRequestSeconds': round(sum(waits[1]), 3),
        'unknown': sum(s['observedAt'] is None for s in units.values()),
        'stale': sum(s['observedAt'] is not None and finished - s['observedAt'] > MAX_OBSERVATION_AGE
                     for s in units.values()),
        'blocked': sum(s['status'] == 'blocked' for s in units.values()),
    }
    return {'evidence': evidence, 'attemptedAt': attempted_at, 'status': overall,
            'transferred': sum(transferred.values()), 'galleryCards': copied, 'streams': report,
            'publicationCapacity': publication_capacity,
            'slowSingle': {'stream': retry[0], 'source': retry[1]} if retry else None,
            'nextUnit': {'stream': next_unit[0], 'source': next_unit[1]},
            'budgetExhausted': budget_exhausted or bool(active)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ['config', 'sources', 'state']:
        parser.add_argument('--' + name, required=True)
    parser.add_argument('--entrance-port', type=int)
    parser.add_argument('--max-seconds', type=int, choices=range(1, 241), default=70, metavar='1..240')
    args = parser.parse_args()
    path = pathlib.Path(args.state)
    now = time.time()
    caught = 0
    try:
        previous = json.loads(path.read_text()) if path.exists() else {}
        checkpoint = previous.get('lastCaughtUpAt', previous.get('lastAttemptAt', now))
        if type(checkpoint) not in (int, float) or not 0 <= checkpoint <= now:
            raise ValueError('invalid monitor checkpoint')
        caught = checkpoint
        result = run(args, previous)
        if result['status'] == 'caught-up':
            caught = min(direction['observedAt'] for stream in result['streams'].values()
                         for direction in stream['directions'].values())
        reason = ('blocked' if result['status'] == 'blocked'
                  else None if time.time() - caught <= MAX_OBSERVATION_AGE else 'replication-lag')
        result.update(health='ok' if reason is None else 'error', reason=reason)
    except (OSError, ValueError, TypeError, KeyError, AttributeError):
        result = {'health': 'error', 'reason': 'transport-or-invalid-status', 'status': 'blocked'}
    result['lastAttemptAt'] = now
    result['lastCaughtUpAt'] = caught
    result['lastObservedAt'] = time.time()
    write_monitor(path, result)
    print(json.dumps(result))
    return 0 if result['health'] == 'ok' else 1


if __name__ == '__main__':
    raise SystemExit(main())
