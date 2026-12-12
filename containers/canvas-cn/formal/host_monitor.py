"""Read-only host sampling and bounded infrastructure notifications.

Runtime state belongs in /var/lib/canvas-ops-monitor, outside Canvas data.
Network counters include all eth0 traffic; they are NOT billable traffic.
"""
import argparse
import datetime
import http.client
import importlib.util
import json
import os
from pathlib import Path
import shutil
import socket
import ssl
import subprocess
import time
import urllib.error
import urllib.request
import uuid
import hashlib
import ipaddress

_spec = importlib.util.spec_from_file_location('observations', Path(__file__).with_name('observations.py'))
_observations = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_observations)
http_window, record_history = _observations.http_window, _observations.record_history

# These remain in monitor.json and history. They do not require an owner's email.
RECORD_ONLY = {'http-agent-errors', 'cpu-high',
               'memoryPct', 'egress-high', 'http-auth-slow', 'http-projects-slow',
               'http-gallery-slow', 'http-api-other-slow', 'certificate-expiring'}
CRITICAL = {'disk-critical', 'certificate-critical', 'public-listener-drift',
            'egress-critical', 'daily-backup-failed', 'backup-stale', 'version-lag',
            'runtime-config-drift', 'certificate-urgent', 'certificate-check-failed',
            'service-canvas-cn-formal', 'service-canvas-cn-ingress', 'service-nginx',
            'http-page-errors', 'http-auth-errors', 'http-projects-errors',
            'http-gallery-errors', 'http-api-other-errors', 'http-static-errors',
            'http-sync-errors', 'business-unavailable', 'runtime-memory-pressure',
            'runtime-memory-headroom', 'runtime-memory-check-failed'}
RECOVERY_SECONDS = 600


def save(path, value):
    temp = path.with_suffix('.next')
    with temp.open('w', encoding='utf-8') as stream:
        os.chmod(temp, 0o600)
        json.dump(value, stream)
    os.replace(temp, path)


def load(path):
    return json.loads(path.read_text()) if path.exists() else {}


def runtime_checks(release=Path('/opt/analog-canvas/current-formal'),
                   units=Path('/etc/systemd/system'), run=subprocess.run):
    """Observe listeners and release-owned config; never expose config bodies."""
    try:
        release = release.resolve()
        listeners = run(['ss', '-H', '-lnt'], capture_output=True, text=True, check=True, timeout=5)
        exposed, https = set(), set()
        for line in listeners.stdout.splitlines():
            address, port = line.split()[3].rsplit(':', 1)
            address = address.strip('[]').split('%')[0]
            ip = None if address == '*' else ipaddress.ip_address(address)
            if ip is not None and ip.is_loopback:
                continue
            if int(port) not in (22, 443):
                exposed.add(int(port))
            if int(port) == 443:
                https.add(ip.version if ip else 0)
        manifest = load(release / 'release.json')['files']
        changed = []
        # Every module the runtime loads: the Worker's are all of worker/.
        runtime = ['config.capnp', 'artifact-storage.capnp', 'egress.mjs',
                   *sorted(n for n in manifest if n.startswith('worker/'))]
        for name in runtime:
            if name in manifest:
                path = release / name
                if not path.is_file() or hashlib.sha256(path.read_bytes()).hexdigest() != manifest[name]:
                    changed.append(name)
        for name in ('canvas-cn-formal.service', 'canvas-cn-project-sync.service',
                     'canvas-cn-resource-sync.service', 'canvas-cn-analytics-sync.service'):
            expected, installed = release / name, units / name
            if not expected.is_file():
                continue
            if not installed.is_file() or expected.read_bytes() != installed.read_bytes():
                changed.append(name)
            overrides = run(['systemctl', 'show', name, '--property=DropInPaths', '--value'],
                            capture_output=True, text=True, check=True, timeout=5)
            if overrides.stdout.strip():
                changed.append(name + ':override')
        return {'available': True, 'unexpectedPublicTcp': sorted(exposed),
                'httpsFamilies': sorted(https), 'changed': sorted(changed)}
    except (OSError, ValueError, KeyError, IndexError, TypeError, AttributeError, subprocess.SubprocessError):
        return {'available': False}


def process_memory(root=Path('/sys/fs/cgroup/system.slice/canvas-cn-formal.service')):
    """Observe the service's own budget, not the host's unrelated free RAM."""
    try:
        pressure = next(line for line in (root / 'memory.pressure').read_text().splitlines()
                        if line.startswith('full '))
        fields = dict(part.split('=', 1) for part in pressure.split()[1:])
        high = (root / 'memory.high').read_text().strip()
        return {'available': True, 'current': int((root / 'memory.current').read_text()),
                'high': None if high == 'max' else int(high),
                'pressureFull10': float(fields['avg10'])}
    except (OSError, ValueError, KeyError, StopIteration):
        return {'available': False}


def business_probe():
    try:
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
        with opener.open('http://127.0.0.1:8794/__regional/health', timeout=3) as response:
            body = json.loads(response.read(4096))
            return {'ready': response.status == 200 and body.get('ready') is True}
    except (OSError, ValueError, TypeError, AttributeError):
        return {'ready': False}


def observe_release(current, monitor_path, fetcher):
    """Observe Production even while the updater or the handover is blocked."""
    release = {'fresh': False}
    try:
        release['status'] = load(monitor_path).get('status')
    except (OSError, ValueError, AttributeError):
        pass
    try:
        installed = current.resolve(strict=True)
        if _observations.SHA.fullmatch(installed.name) and (installed / '.verified').is_file():
            release['serving'] = installed.name
    except OSError:
        pass
    try:
        published = _observations.read_current(fetcher)
        if _observations.verified_overseas(fetcher, published):
            release.update(candidate=published['commit'], fresh=True)
    except (OSError, ValueError, http.client.HTTPException, _observations.ReleaseError):
        pass
    return release


# The preceding installer only copies the two monitor scripts.
_module = Path(__file__).with_name('maintenance.py')
if not _module.exists():
    _module = _module.parents[2] / 'formal-releases' / _module.parent.name / _module.name
_spec = importlib.util.spec_from_file_location('maintenance', _module)
_maintenance = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_maintenance)


def backup_metrics(backups, now, previous, estimate=None):
    result = dict(backupAgeHours=None, backupVerificationFailed=False)
    try:
        capacity = load(backups / 'capacity.json')
        required = capacity.get('requiredBytes')
        stale = True
        if (isinstance(estimate, dict) and type(estimate.get('requiredBytes')) is int
              and estimate['requiredBytes'] > 0 and type(estimate.get('measuredAt')) in (float, int)
              and estimate['measuredAt'] <= now):
            age = now - estimate['measuredAt']
            stale = age > 1200
            required = max(estimate['requiredBytes'], required if stale and type(required) is int else 0)
            result['backupEstimateAgeSeconds'] = int(age)
        if type(required) is int and required > 0:
            result.update(backupRequiredBytes=required, backupFreeBytes=shutil.disk_usage(backups).free)
        result['backupEstimateStale'] = stale
        result['backupCleanup'] = load(backups / 'cleanup.json')
        pid = capacity.get('pid')
        result['backupRunning'] = (type(pid) is int and pid > 0 and Path(f'/proc/{pid}').exists()
                                   and Path(f'/proc/{pid}').stat().st_ino == capacity.get('processInode'))
    except (OSError, ValueError, AttributeError):
        result['backupEstimateStale'] = True
    for point in _maintenance.archive_inventory(backups):
        if point.kind != 'daily':
            continue
        captured = point.captured_at.replace(tzinfo=datetime.UTC).timestamp()
        if captured > now:
            result['backupVerificationFailed'] = True
            continue
        try:
            info = (point.path / 'state.tar.gz').stat()
            identity = [point.digest, info.st_dev, info.st_ino, info.st_size, info.st_ctime_ns, info.st_mtime_ns]
            if identity != previous.get('verifiedDaily'):
                _maintenance.Snapshot.verify_checksum(point.path)
            result.update(verifiedDaily=identity, backupAgeHours=(now - captured) / 3600)
            break
        except (OSError, ValueError, RuntimeError):
            result['backupVerificationFailed'] = True
    return result


def action_window(now, run=subprocess.run):
    """Count only the Worker's explicit outcomes, never infer a write from HTTP."""
    outcomes = ('refused', 'syncing', 'unconfirmed', 'visible', 'mixed', 'superseded')
    pattern = '^regional-action (' + '|'.join(outcomes) + ')$'
    try:
        result = run(['journalctl', '-q', '-u', 'canvas-cn-formal.service', '-o', 'cat',
                      '--since', '@' + str(int(now) - 300), '--until', '@' + str(int(now)),
                      '--grep', pattern, '-n', '4097', '--no-pager'],
                     capture_output=True, text=True, timeout=3)
    except (OSError, ValueError, subprocess.SubprocessError):
        return {'available': False}
    if result.returncode != 0:
        return {'available': False}
    lines = result.stdout.splitlines()
    counts = {}
    for line in lines[:4096]:
        value = line.removeprefix('regional-action ')
        if line.startswith('regional-action ') and value in outcomes:
            counts[value] = counts.get(value, 0) + 1
    return {'available': True, 'incomplete': len(lines) > 4096, 'counts': counts}


def collect(previous):
    now = time.time()
    memory = {line.split(':')[0]: int(line.split()[1]) for line in
              Path('/proc/meminfo').read_text().splitlines()
              if line.startswith(('MemTotal:', 'MemAvailable:'))}
    disk = shutil.disk_usage('/')
    fs = os.statvfs('/')
    cpu = [int(x) for x in Path('/proc/stat').read_text().splitlines()[0].split()[1:9]]
    metrics = {
        'at': now, 'boot': Path('/proc/sys/kernel/random/boot_id').read_text().strip(),
        'cpuTotal': sum(cpu), 'cpuIdle': cpu[3] + cpu[4],
        'memoryPct': 100 * (1 - memory['MemAvailable'] / memory['MemTotal']),
        'diskPct': 100 * disk.used / (disk.used + disk.free),
        'diskFreeBytes': disk.free,
        'inodePct': 100 * (1 - fs.f_favail / fs.f_files) if fs.f_files else 0,
        'rxBytes': int(Path('/sys/class/net/eth0/statistics/rx_bytes').read_text()),
        'txBytes': int(Path('/sys/class/net/eth0/statistics/tx_bytes').read_text()),
    }
    metrics['services'] = {}
    for name in ['canvas-cn-formal', 'canvas-cn-ingress', 'nginx']:
        result = subprocess.run(['systemctl', 'is-active', name], capture_output=True,
                                text=True, timeout=5)
        metrics['services'][name] = result.returncode == 0
    backup_root = Path('/var/backups/analog-canvas-formal')
    # This unit intentionally cannot walk the private state directories.
    release_state = Path('/var/lib/canvas-cn-release/monitor.json')
    try:
        estimate = load(release_state).get('backupBudget') or {}
    except (OSError, ValueError, AttributeError):
        estimate = {}
    metrics.update(backup_metrics(backup_root, now, previous, estimate))
    result = subprocess.run(['systemctl', 'show', 'canvas-cn-formal-backup.service',
                             '--property=Result', '--value'], capture_output=True,
                            text=True, timeout=5)
    metrics['dailyBackupResult'] = result.stdout.strip() if result.returncode == 0 else 'unavailable'
    try:
        with socket.create_connection(('127.0.0.1', 443), timeout=5) as connection:
            with ssl.create_default_context().wrap_socket(
                    connection, server_hostname='analog-canvas.tokenzhang.com') as tls:
                metrics['certificateDays'] = (ssl.cert_time_to_seconds(tls.getpeercert()['notAfter']) - now) / 86400
    except (OSError, ValueError):
        metrics['certificateDays'] = None
    metrics['http'] = http_window(Path('/var/log/nginx/canvas-ops.log'), now)
    metrics['runtime'] = runtime_checks()
    metrics['actions'] = action_window(now)
    metrics['business'] = business_probe()
    metrics['processMemory'] = process_memory()
    metrics['release'] = observe_release(Path('/opt/analog-canvas/current-formal'),
                                         release_state,
                                         _observations.Fetcher(_observations.TRANSPORT_ORIGIN, timeout=5))
    return metrics


def release_observed(release):
    return bool(release.get('fresh') and release.get('serving') and release.get('candidate'))


def evaluate(metrics, previous, since, now):
    """Return sustained conditions; changing boot or a long gap resets rate baselines."""
    raw = {}
    if metrics.get('business', {}).get('ready') is False:
        raw['business-unavailable'] = 120
    process = metrics.get('processMemory')
    if process is not None:
        if not process.get('available'):
            raw['runtime-memory-check-failed'] = 120
        else:
            if process['pressureFull10'] >= 10:
                raw['runtime-memory-pressure'] = 120
            if process.get('high') and process['current'] >= .9 * process['high']:
                raw['runtime-memory-headroom'] = 300
    runtime = metrics.get('runtime')
    if runtime is not None:
        if not runtime.get('available'):
            raw['runtime-check-failed'] = 120
        else:
            if runtime['unexpectedPublicTcp'] or runtime['httpsFamilies'] != [4, 6]:
                raw['public-listener-drift'] = 120
            if runtime['changed']:
                raw['runtime-config-drift'] = 120
    for key, threshold in [('inodePct', 80), ('memoryPct', 90)]:
        if metrics[key] >= threshold:
            raw[key] = 120
    budget = metrics.get('backupRequiredBytes')
    if budget is None:
        # Older capture tools have not measured their staging workspace yet.
        if metrics['diskPct'] >= 80:
            raw['diskPct'] = 120
        if metrics['diskPct'] >= 90:
            raw['disk-critical'] = 120
    else:
        backup_free = metrics.get('backupFreeBytes', metrics['diskFreeBytes'])
        if not metrics.get('backupRunning') and backup_free < budget:
            raw['backup-headroom'] = 300
        if min(metrics['diskFreeBytes'], backup_free) < 1024**3:
            raw['disk-critical'] = 120
    if metrics.get('backupVerificationFailed'):
        raw['daily-backup-failed'] = 120
    if metrics['backupAgeHours'] is None or metrics['backupAgeHours'] > 26:
        raw['backup-stale'] = 120
    if metrics.get('dailyBackupResult', 'success') != 'success':
        raw['daily-backup-failed'] = 120
    if metrics['certificateDays'] is None:
        raw['certificate-check-failed'] = 120
    elif metrics['certificateDays'] < 30:
        raw['certificate-expiring'] = 120
        if metrics['certificateDays'] < 14:
            raw['certificate-urgent'] = 120
        if metrics['certificateDays'] < 7:
            raw['certificate-critical'] = 120
    for service, active in metrics['services'].items():
        if not active:
            raw['service-' + service] = 120
    http = metrics.get('http')
    if http is not None:
        if not http['available']:
            raw['http-monitor-missing'] = 120
        elif http['incomplete']:
            raw['http-monitor-backlog'] = 300
        for category, group in http['groups'].items():
            count = group['requests']
            if count < 20:
                continue
            # Overlapping five-minute windows must not confirm their own errors.
            cutoff = max(now - 120, previous.get('at', now - 120))
            fresh = group.get('lastErrorAt', now) > cutoff
            if group.get('lastBurstAt', cutoff) > cutoff:
                raw['http-' + category + '-errors'] = 0
            elif fresh and group['serverErrors'] >= 5 and group['serverErrors'] / count >= .1:
                raw['http-' + category + '-errors'] = 120
            # Do not treat long simulation/Agent calls or downloads as slow APIs.
            if category in {'auth', 'projects', 'gallery', 'api-other'}:
                slower_than_three = sum(group['histogram'][4:])
                if slower_than_three / count >= .2:
                    raw['http-' + category + '-slow'] = 300
    lag_started = since.get('version-lag')
    if not isinstance(lag_started, (float, int)) or not 0 <= lag_started <= now:
        lag_started = None
    elapsed = now - previous.get('at', now)
    if previous and (metrics['boot'] != previous.get('boot') or elapsed > 180 or elapsed < 0):
        since = {}
    if metrics['boot'] == previous.get('boot') and 10 <= elapsed <= 180:
        total = metrics['cpuTotal'] - previous['cpuTotal']
        idle = metrics['cpuIdle'] - previous['cpuIdle']
        if total > 0 and 0 <= idle <= total:
            metrics['cpuPct'] = 100 * (1 - idle / total)
            if metrics['cpuPct'] >= 85:
                raw['cpu-high'] = 300
        for direction in ['rx', 'tx']:
            delta = metrics[direction + 'Bytes'] - previous[direction + 'Bytes']
            if delta >= 0:
                metrics[direction + 'Mbps'] = delta * 8 / elapsed / 1_000_000
        # Only transmit throughput is compared with the configured 100 Mbps ceiling.
        if metrics.get('txMbps', 0) >= 70:
            raw['egress-high'] = 300
        if metrics.get('txMbps', 0) >= 90:
            raw['egress-critical'] = 120
    sustained = {}
    for condition, delay in raw.items():
        started = since.get(condition, now)
        if not isinstance(started, (float, int)) or not 0 <= started <= now:
            started = now
        sustained[condition] = started
    conditions = [k for k, started in sustained.items() if now - started >= raw[k]]
    release = metrics.get('release', {})
    if release_observed(release):
        if release['serving'] != release['candidate']:
            started = now if lag_started is None else lag_started
            sustained['version-lag'] = started
            if now - started >= 1800:
                conditions.append('version-lag')
    elif lag_started is not None:
        sustained['version-lag'] = lag_started
    return sorted(conditions), sustained


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def send_pending(pending, config):
    request = urllib.request.Request('https://api.resend.com/emails',
        data=json.dumps({'from': config['from'], 'to': [config['to']],
                         'subject': '[Canvas CN] Infrastructure ' + ('RECOVERED' if not pending['conditions'] else 'WARNING'),
                         'text': 'Host: canvas-cn-prod-01\nConditions: ' +
                                 (', '.join(pending['conditions']) or
                                  ('recovered ' + ', '.join(pending['recovered']) if pending.get('recovered') else 'healthy')) +
                                 '\nInspect /var/lib/canvas-ops-monitor/monitor.json.\nNo automatic remediation was performed.'}).encode(),
        headers={'Authorization': 'Bearer ' + config['apiKey'], 'Content-Type': 'application/json',
                 'Idempotency-Key': pending['key'], 'User-Agent': 'Canvas-Ops-Monitor/1'})
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    with opener.open(request, timeout=15) as response:
        raw = response.read(8193)
        if response.status != 200 or len(raw) > 8192:
            raise ValueError('invalid-mail-response')
        receipt = json.loads(raw)
        if not isinstance(receipt.get('id'), str) or not receipt['id']:
            raise ValueError('missing-mail-receipt')
        return receipt['id']


def incident(condition, outage):
    if condition in ('backup-headroom', 'daily-backup-failed', 'backup-stale'):
        return 'backup'
    if condition in ('disk-critical', 'diskPct', 'inodePct'):
        return 'disk'
    if condition.startswith('certificate-'):
        return 'certificate'
    if condition in OUTAGE or (outage and condition.startswith('http-') and condition.endswith('-errors')):
        return 'availability'
    return condition


OUTAGE = {'business-unavailable', 'service-canvas-cn-formal', 'service-canvas-cn-ingress', 'service-nginx'}


def next_notice(state, conditions, now, release_converged, pending_conditions):
    previous = state.get('accepted', [])
    outage = bool(OUTAGE.intersection(previous + conditions + list(pending_conditions)))
    active = {incident(c, outage) for c in conditions}
    unresolved = active | {incident(c, outage) for c in pending_conditions if c not in RECORD_ONLY}
    known = {incident(c, outage) for c in previous}
    critical = {incident(c, outage) for c in previous if c in CRITICAL}
    escalation = {incident(c, outage) for c in conditions if c in CRITICAL} - critical

    # Upgrade old delivery state without replaying an accepted notification.
    clocks = state.setdefault('recoveries', {})
    old = state.pop('healthySince', now)
    for key in list(clocks):
        if key not in known or key in unresolved or (key == 'version-lag' and not release_converged):
            clocks.pop(key)
    for key in known - unresolved:
        if key != 'version-lag' or release_converged:
            clocks.setdefault(key, old)
    recovered = sorted(k for k, since in clocks.items() if now - since >= RECOVERY_SECONDS)
    new = active - known
    if new or escalation:
        return {'conditions': [c for c in conditions if incident(c, outage) in new | escalation]}
    if recovered:
        return {'conditions': [], 'recovered': recovered,
                'remaining': [c for c in previous if incident(c, outage) not in recovered]}
    # Remember correlated symptoms, without losing an already reached severity.
    state['accepted'] = sorted(set(previous) | {c for c in conditions if incident(c, outage) in known})
    return None


def after_receipt(previous, pending):
    if pending['conditions']:
        return sorted(set(previous) | set(pending['conditions']))
    if 'recovered' not in pending:
        return []  # Previously queued whole-host recovery.
    cleared = set(pending['prior']) - set(pending['remaining'])
    return sorted(set(previous) - cleared)


def notify(path, conditions, config, now, sender=send_pending, *, release_converged=True,
           pending_conditions=()):
    conditions = sorted(set(conditions) - RECORD_ONLY)
    state = load(path)
    previous = state.get('accepted', [])
    # Downgraded readers must never mistake a partial recovery for an all-clear.
    recovery = state.get('pendingRecovery')
    if not previous or (recovery and state.get('lastSent', 0) > recovery['created']):
        # A downgraded sender may have already confirmed whole-host recovery.
        state.pop('pendingRecovery', None)
        state.pop('recoveries', None)
    field = 'pending' if 'pending' in state else 'pendingRecovery'
    pending = state.get(field)
    if pending:
        # Keep the body and key immutable until delivery is acknowledged.
        known = set(after_receipt(previous, pending))
        queued = set(state.get('queuedCritical', []))
        state['queuedCritical'] = sorted(queued | ((set(conditions) & CRITICAL) - known))
        state.pop('recoveries', None)
        save(path, state)
    else:
        conditions = sorted(set(conditions) | set(state.pop('queuedCritical', [])))
        notice = next_notice(state, conditions, now, release_converged, pending_conditions)
        if notice is None:
            save(path, state)
            return 'recovery-confirming' if previous and not conditions else 'healthy-or-suppressed'
        pending = dict(notice, key='canvas-ops-' + str(uuid.uuid4()), created=now)
        field = 'pending' if pending['conditions'] else 'pendingRecovery'
        if field == 'pendingRecovery':
            pending['prior'] = previous
        state[field] = pending
        save(path, state)
    if not 0 <= now - pending['created'] < 23 * 3600:
        raise ValueError('delivery-uncertain-reconcile-required')
    receipt = sender(pending, config)
    notified = after_receipt(previous, pending)
    for key in pending.get('recovered', []):
        state.get('recoveries', {}).pop(key, None)
    state.update(accepted=notified, lastSent=now, receipt=receipt)
    state.pop(field)
    state.pop('healthySince', None)
    save(path, state)
    return 'accepted-by-mail-service'


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--state-dir', required=True)
    parser.add_argument('--config')
    parser.add_argument('--sample-only', action='store_true')
    args = parser.parse_args()
    root = Path(args.state_dir)
    try:
        previous = load(root / 'sample.json')
        metrics = collect(previous.get('metrics', {}))
        conditions, since = evaluate(metrics, previous.get('metrics', {}), previous.get('since', {}), metrics['at'])
        if 'version-lag' in since:
            metrics['release']['lagSeconds'] = round(metrics['at'] - since['version-lag'])
        history = record_history(load(root / 'history.json'), metrics, previous.get('metrics', {}))
        save(root / 'history.json', history)
        save(root / 'sample.json', {'metrics': metrics, 'since': since})
        save(root / 'monitor.json', {'checkedAt': metrics['at'], 'conditions': conditions,
             'pendingConditions': sorted(since), 'metrics': metrics, 'billingTraffic': False})
        outcome = 'sample-only'
        if not args.sample_only:
            config = load(Path(args.config))
            if any(not isinstance(config.get(k), str) or not config[k].strip()
                   or '\n' in config[k] or '\r' in config[k] for k in ['apiKey', 'from', 'to']):
                raise ValueError('invalid-mail-config')
            release = metrics['release']
            converged = release_observed(release) and release['serving'] == release['candidate']
            outcome = notify(root / 'delivery.json', conditions, config, metrics['at'],
                             release_converged=converged, pending_conditions=since)
        print(json.dumps({'conditions': conditions, 'notification': outcome}))
        return 0
    except Exception as error:
        # Never print exception text: HTTP/config errors can contain credentials.
        print(json.dumps({'error': type(error).__name__}))
        return 1


if __name__ == '__main__':
    raise SystemExit(main())
