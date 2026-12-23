#!/usr/bin/env python3
"""Independently watch replication health and deliver bounded email alerts."""
import argparse
import json
import math
import os
import pathlib
import re
import time
import urllib.parse
import urllib.request
import uuid
from datetime import datetime, timezone

CONFIRMATION_SECONDS = 120
STALE_WARNING_SECONDS = 300
RECOVERY_SECONDS = 600
IMMEDIATE_SYNC_FAILURES = {'blocked', 'disabled', 'journal-capacity', 'reader-incompatible'}
IMMEDIATE_RELEASE_FAILURES = {'uncertain-write'}
PROGRESS_STALL_SECONDS = 300
BACKLOG_LIMIT_SECONDS = 1800


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, request, file, code, message, headers, new_url):
        return None


def write_state(path, state):
    temp = path.with_suffix('.next')
    with temp.open('w', encoding='utf-8') as output:
        os.chmod(temp, 0o600)
        json.dump(state, output)
    os.replace(temp, path)


def condition(status, now, stale_seconds=120):
    try:
        at = status.get('lastObservedAt', status.get('lastAttemptAt'))
        if type(at) not in [int, float] or not math.isfinite(at) or at > now or now - at > stale_seconds:
            return 'stale-monitor'
        if 'streams' in status:
            directions = [direction for stream in status['streams'].values()
                          for direction in stream['directions'].values()]
            if any(d.get('status') == 'blocked' and d.get('reason') in ('resource-version-unsupported', 'resource-schema-newer')
                   for d in directions):
                return 'reader-incompatible'
            if status.get('reason') != 'blocked':
                unfinished = [d for d in directions if d.get('status') != 'caught-up']
                if unfinished and all(d.get('reason') == 'stale-observation' for d in unfinished):
                    return 'stale-observation'
                if status.get('health') == 'ok' and status.get('status') in ('sent', 'retry', 'pending'):
                    return 'replication-lag'
        if status.get('health') == 'ok':
            return 'ok'
        if status.get('status') in ('settling', 'awaiting-verification', 'source-changed', 'handover-deferred'):
            return 'previous-failure'
        if status.get('status') == 'uncertain-write':
            return 'uncertain-write'
        reasons = {'retry', 'blocked', 'disabled', 'write-fenced', 'journal-capacity',
                   'replication-lag', 'transport-or-invalid-status',
                   'release-failed', 'release-rolled-back'}
        return status.get('reason') if status.get('reason') in reasons else 'invalid-monitor'
    except (OSError, ValueError, TypeError, KeyError, AttributeError):
        return 'invalid-monitor'


def observe_confirmation(state, field, now):
    since = state.get(field)
    if type(since) not in [int, float] or not 0 <= since <= now:
        since = state[field] = now
    if field == 'staleSince':
        return now - since < STALE_WARNING_SECONDS
    return now - since < (RECOVERY_SECONDS if field == 'recoverySince' else CONFIRMATION_SECONDS)


def observe_scope_health(path, state, previous, health, now, immediate, retry_grace):
    pending = state.get('pending')
    pending_condition = pending['condition'] if pending is not None else 'ok'
    before = state.copy()
    if (pending is not None and health in immediate and pending_condition not in immediate
            and not (previous == 'stale-observation' and pending_condition != 'ok')
            and (pending_condition == 'ok' or not state.get('warningEscalated'))
            and (pending_condition == 'ok' or previous not in immediate)):
        state.setdefault('queuedUrgent', health)

    if health == 'ok':
        incident_open = (previous != 'ok' or pending_condition not in ('ok', 'test')
                         or 'queuedUrgent' in state)
        field = 'recoverySince' if incident_open else None
    elif health == 'stale-observation':
        # A preceding transport retry is not evidence of prolonged blindness.
        field = 'staleSince'
    elif health not in immediate and retry_grace:
        # Keep the existing retry clock across upgrades and soft reason changes.
        field = 'retrySince'
    else:
        field = None

    for other in ('retrySince', 'recoverySince', 'staleSince'):
        if other != field:
            state.pop(other, None)
    waiting = field is not None and observe_confirmation(state, field, now)
    if state != before:
        write_state(path, state)
    return waiting


def publication_progress(state, report, health, now):
    """Defer mail, never health or cursors, while every pending direction advances."""
    if health == 'ok':
        state.pop('publicationProgress', None)
        state.pop('publicationBacklogSince', None)
        return False
    if health != 'replication-lag':
        return False
    try:
        streams = report['streams']
        if not isinstance(streams, dict) or not streams:
            return False
        previous = state.get('publicationProgress', {})
        progress = {}
        for stream, report in streams.items():
            directions = report['directions']
            for target in ('cn', 'overseas'):
                direction = directions[target]
                if direction['status'] == 'caught-up' or direction.get('reason') == 'stale-observation':
                    continue
                if direction['status'] not in ('sent', 'retry', 'pending'):
                    return False
                key = stream + '/' + target
                old = previous.get(key, {})
                cursor = direction['cursor']
                if cursor is not None and (type(cursor) is not int or cursor < 0):
                    return False
                prior_cursor = old.get('cursor')
                if cursor is None and prior_cursor is None:
                    return False
                if cursor is not None and prior_cursor is not None and cursor < prior_cursor:
                    return False
                advanced = cursor is not None and (prior_cursor is None or cursor > prior_cursor)
                progress[key] = {'cursor': cursor if cursor is not None else prior_cursor,
                                 'at': now if advanced else old.get('at', now)}
        if not progress:
            return False
        state['publicationProgress'] = progress
        started = state.setdefault('publicationBacklogSince', now)
        return (0 <= now - started < BACKLOG_LIMIT_SECONDS
                and all(0 <= now - item['at'] < PROGRESS_STALL_SECONDS for item in progress.values()))
    except (OSError, ValueError, TypeError, KeyError, AttributeError):
        # Old or malformed reports cannot prove progress; retain ordinary alarms.
        return False


def sync_details(scope, path):
    """Describe durable checkpoints without copying private monitor or peer payloads."""
    def cursor(value):
        return str(value) if type(value) is int and value >= 0 else 'unknown'

    try:
        report = json.loads(path.read_text())
        if scope == 'Release':
            stage = report.get('failureStage')
            problem = report.get('failureClass')
            if stage in {'handover', 'capture', 'service-units', 'nginx', 'switch', 'readiness',
                         'release-check', 'release-headroom', 'rolled-back', 'backup-headroom',
                         'backup-failed', 'archive-failed',
                         'incompatible-project-operation-format', 'incompatible-project-format',
                         'project-operation-proof-unavailable', 'runtime-not-ready', 'uncertain-write'} and problem in {
                         'command', 'timeout', 'io', 'validation', 'not-ready', 'unexpected',
                         'retry', 'release-failed', 'release-rolled-back'}:
                return f'Stage: {stage} / {problem}\n'
        if scope == 'Project':
            checkpoints = {'pull': ('overseas -> cn', cursor(report.get('received'))),
                           'push': ('cn -> overseas', cursor(report.get('acknowledged')))}
            direction = report.get('direction')
            if direction not in checkpoints:
                return ''.join(f'{label}, cursor {value}\n' for label, value in checkpoints.values())
            label, value = checkpoints[direction]
            stage = report.get('stage')
            if not isinstance(stage, str) or not re.fullmatch('[a-z-]{1,24}', stage):
                stage = 'unknown stage'
            http = report.get('httpStatus')
            code = f' HTTP {http}' if type(http) is int and 100 <= http < 600 else ''
            return f'{label}, cursor {value}, {stage}{code}\n'
        if scope == 'Publication':
            details = []
            for stream, data in report.get('streams', {}).items():
                if not isinstance(stream, str) or not re.fullmatch('[a-z0-9-]{1,64}', stream):
                    continue
                for target, source in [('cn', 'overseas'), ('overseas', 'cn')]:
                    item = data['directions'][target]
                    status = item.get('status')
                    order = ('blocked', 'retry', 'pending', 'sent')
                    if status not in order:
                        continue
                    reason = item.get('reason')
                    detail = f', {reason}' if isinstance(reason, str) and re.fullmatch('[a-z0-9-]{1,64}', reason) else ''
                    line = f"{stream} {source} -> {target}, cursor {cursor(item.get('cursor'))}, {status}{detail}\n"
                    details.append((order.index(status), line))
            return ''.join(line for _, line in sorted(details)[:3])
    except (OSError, ValueError, TypeError, KeyError, AttributeError):
        pass
    return ''


def capacity(report):
    # Do not claim recovery from a missing, stale or malformed peer sample.
    samples = report.get('journal', {}) if isinstance(report, dict) else {}
    levels = []
    details = []
    for region in ('cn', 'overseas'):
        entry = samples.get(region) if isinstance(samples, dict) else None
        if not isinstance(entry, dict):
            continue
        used, limit = entry.get('used'), entry.get('limit')
        if not (type(used) is int and type(limit) is int and 0 <= used <= 2**53 and 0 < limit <= 2**53):
            continue
        levels.append(100 * used // limit)
        details.append(f'{region} {used / 1048576:.1f} / {limit / 1048576:.1f} MiB ({100 * used / limit:.1f}%)')
    maximum = max(levels, default=0)
    if maximum >= 90:
        return 'journal-critical', details
    if maximum >= 80:
        return 'journal-warning', details
    return ('ok' if len(levels) == 2 else None), details


def journal_condition(report, maintenance, now, fresh):
    level, details = capacity(report if fresh else None)
    if not maintenance:
        return level, details
    try:
        sample = json.loads(pathlib.Path(maintenance).read_text())
        status = sample['status']
        since = sample['since']
        observed = sample['observedAt']
        if not (0 <= since <= observed <= now and now - observed < 2700
                and status in ('waiting-cloud-coverage', 'failed', 'busy', 'more', 'complete', 'unconfirmed')):
            raise ValueError()
    except (ValueError, KeyError, TypeError, OSError):
        status, since = 'monitor-unavailable', 0
    details.append('Reclamation: ' + status)
    if status == 'unconfirmed':
        return 'journal-unconfirmed', details
    if level == 'journal-critical':
        return 'journal-critical', details
    if status != 'complete':
        grace = 10800 if status in ('waiting-cloud-coverage', 'more') else 1800
        if now - since >= grace:
            return 'journal-warning', details
        if level == 'ok':
            return None, details
    return level, details


def run(args):
    scope = getattr(args, 'scope', 'Project')
    path = pathlib.Path(args.state)
    # Always deliver replication incidents first, even when capacity is already high.
    if scope != 'Project' or args.test:
        return deliver(args, scope, path)
    try:
        result = deliver(args, scope, path)
    finally:
        # An unresolved send in one channel cannot suppress the other channel.
        journal = deliver(args, 'Journal', path.with_name(path.name + '.journal'))
    return journal if journal['result'] == 'accepted-by-mail-service' else result


def deliver(args, scope, state_path):
    service = {'Publication': 'canvas-cn-resource-sync.service',
               'Analytics': 'canvas-cn-analytics-sync.service',
               'Release': 'canvas-cn-release.service'}.get(scope, 'canvas-cn-project-sync.service')
    endpoint = urllib.parse.urlsplit(args.mail_endpoint)
    local_test = endpoint.scheme == 'http' and endpoint.hostname == '127.0.0.1' and endpoint.path == '/emails'
    if args.mail_endpoint != 'https://api.resend.com/emails' and not local_test:
        raise ValueError('unsupported mail endpoint')
    config = json.loads(pathlib.Path(args.config).read_text())
    for name in ['apiKey', 'from', 'to']:
        if not isinstance(config.get(name), str) or not config[name].strip() or '\n' in config[name] or '\r' in config[name]:
            raise ValueError('invalid mail configuration')
    state = json.loads(state_path.read_text()) if state_path.exists() else {}
    now = time.time()
    try:
        report = json.loads(pathlib.Path(args.monitor).read_text())
    except (OSError, ValueError):
        report = None
    health = condition(report, now, getattr(args, 'stale_seconds', 120))
    journal_details = []
    if scope == 'Project' and state.get('acceptedCondition') == 'journal-capacity' and 'pending' not in state and (
            isinstance(report, dict) and 'journal' in report and health != 'stale-monitor'):
        # Persist the accepted incident first. A crash between the two state
        # updates must not open it twice or lose the recovery notification.
        journal_path = state_path.with_name(state_path.name + '.journal')
        journal = json.loads(journal_path.read_text()) if journal_path.exists() else {}
        if journal.get('acceptedCondition', 'ok') == 'ok' and 'pending' not in journal:
            journal['acceptedCondition'] = 'journal-warning'
            write_state(journal_path, journal)
        state.pop('recoverySince', None)
        state.pop('warningEscalated', None)
        state['acceptedCondition'] = 'ok'
        write_state(state_path, state)
    if scope == 'Journal':
        health, journal_details = journal_condition(report, args.maintenance, now, health != 'stale-monitor')
        if health is None and 'pending' not in state:
            if state.pop('recoverySince', None) is not None:
                write_state(state_path, state)
            return {'result': 'no-capacity-observation'}
    progressing = False
    if scope == 'Publication':
        progressing = publication_progress(state, report, health, now)
        if progressing and any(d.get('reason') == 'stale-observation'
                               for stream in report['streams'].values()
                               for d in stream['directions'].values()):
            health = 'stale-observation'
            progressing = False
        if health == 'replication-lag':
            state['observation'] = 'advancing-or-within-grace' if progressing else 'stalled-or-over-budget'
        else:
            state['observation'] = health
        write_state(state_path, state)
    previous = state.get('acceptedCondition', 'ok')
    immediate = IMMEDIATE_RELEASE_FAILURES if scope == 'Release' else IMMEDIATE_SYNC_FAILURES
    if scope == 'Journal':
        immediate = {'journal-critical', 'journal-unconfirmed'}
        if (health == 'journal-unconfirmed' and previous != health and state.get('pending')
                and state['pending']['condition'] != health):
            state['queuedUrgent'] = health
            write_state(state_path, state)
    waiting = observe_scope_health(state_path, state, previous, health, now, immediate,
                                   retry_grace=scope not in ('Release', 'Journal') or health == 'retry')
    pending = state.get('pending')
    if pending is None:
        queued_urgent = state.get('queuedUrgent')
        if not args.test and queued_urgent is None:
            if health == 'previous-failure':
                return {'result': 'previous-failure-retained'}
            if progressing:
                return {'result': 'progressing-backlog-recorded', 'condition': health}
            if waiting:
                return {'result': 'waiting-for-retry' if scope == 'Release' and health == 'retry'
                        else 'waiting-for-confirmation'}
        escalated = (health == 'journal-unconfirmed' and previous != health
                     or health in immediate and previous not in immediate and not state.get('warningEscalated')
                     or previous == 'stale-observation' and health not in ('ok', 'stale-observation'))
        if args.test:
            if state.get('testAccepted'):
                return {'result': 'already-tested'}
            target = 'test'
        elif queued_urgent is not None:
            target = state.pop('queuedUrgent')
        elif health == 'ok' and previous == 'ok':
            return {'result': 'healthy'}
        elif health != 'ok' and previous != 'ok' and not escalated:
            return {'result': 'suppressed'}
        else:
            target = health
        label = {'test': 'TEST', 'ok': 'RECOVERED', 'stale-observation': 'WARNING'}.get(target, 'FAILURE')
        pending = {'key': 'canvas-cn-sync-' + str(uuid.uuid4()), 'condition': target, 'createdAt': now,
                   'body': {'from': config['from'], 'to': [config['to']],
                            'subject': '[Canvas CN] ' + scope + ' sync ' + label,
                            'text': 'Canvas domestic ' + scope + ' synchronization\n'
                                    + 'Status: ' + target + '\n'
                                    + (sync_details(scope, pathlib.Path(args.monitor))
                                       if target == health and target not in ('ok', 'stale-monitor', 'invalid-monitor') else '')
                                    + 'Time (UTC): ' + datetime.now(timezone.utc).isoformat() + '\n'
                                    + 'Inspect ' + service + ' and its private monitor.json on the domestic ECS.\n'
                                    + 'This message contains no Project content or credentials.'}}
        if scope == 'Journal':
            label = {'ok': 'RECOVERED', 'journal-warning': 'WARNING',
                     'journal-critical': 'CRITICAL', 'journal-unconfirmed': 'CRITICAL'}[target]
            pending['body'].update(
                subject='[Canvas] Project Journal ' + label,
                text='Project replication journal\n' +
                     ('Batch unconfirmed. Reconcile both peers before retrying.\n'
                      if target == 'journal-unconfirmed' else '') + '\n'.join(journal_details) +
                     '\nCheck the daily archive, cloud coverage and journal service. '
                     'Capacity is measured separately from replication progress.')
        state['pending'] = pending
        if target != 'test':
            state.pop('retrySince', None)
        if target == 'ok':
            state.pop('recoverySince', None)
        write_state(state_path, state)
    # Resend retains idempotency keys for 24h. Keep margin and stop ambiguous
    # delivery outside that window until an operator checks the mail log.
    created = pending.get('createdAt')
    if type(created) not in [int, float] or not math.isfinite(created) or not 0 <= now - created < 23 * 3600:
        raise ValueError('uncertain delivery expired; reconcile mail log')
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    request = urllib.request.Request(args.mail_endpoint, data=json.dumps(pending['body']).encode(),
                                    headers={'Authorization': 'Bearer ' + config['apiKey'],
                                             'Content-Type': 'application/json', 'Idempotency-Key': pending['key'],
                                             'User-Agent': 'Analog-Canvas-Sync-Monitor/1'})
    with opener.open(request, timeout=20) as response:
        data = response.read(8193)
        if response.status != 200 or len(data) > 8192:
            raise ValueError('invalid mail response')
    receipt = json.loads(data)
    if not isinstance(receipt.get('id'), str) or not receipt['id']:
        raise ValueError('missing mail receipt')
    if pending['condition'] == 'test':
        state['testAccepted'] = True
        state['testReceipt'] = receipt['id']
    else:
        if pending['condition'] == 'ok':
            state.pop('warningEscalated', None)
        elif previous == 'stale-observation' and pending['condition'] != 'stale-observation':
            state['warningEscalated'] = True
        state['acceptedCondition'] = pending['condition']
        state['lastAcceptedAt'] = now
    state.pop('pending')
    write_state(state_path, state)
    return {'result': 'accepted-by-mail-service', 'condition': pending['condition'], 'id': receipt['id']}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for flag in ['config', 'monitor', 'state']:
        parser.add_argument('--' + flag, required=True)
    parser.add_argument('--mail-endpoint', default='https://api.resend.com/emails')
    parser.add_argument('--maintenance', default=os.environ.get('CANVAS_JOURNAL_HEALTH'))
    parser.add_argument('--test', action='store_true')
    parser.add_argument('--scope', choices=['Project', 'Publication', 'Release', 'Analytics'], default='Project')
    parser.add_argument('--stale-seconds', type=int, default=120)
    args = parser.parse_args()
    try:
        print(json.dumps(run(args)))
        return 0
    except (OSError, ValueError, TypeError, KeyError, AttributeError):
        print(json.dumps({'result': 'delivery-failed'}))
        return 1


if __name__ == '__main__':
    raise SystemExit(main())
