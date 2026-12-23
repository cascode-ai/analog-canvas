"""Match a sealed daily archive to an acknowledged Alibaba Cloud ECS file snapshot."""
import json
import os
from pathlib import Path
import re
import stat
import time

LOGS = Path('/opt/alibabacloud/hbrclient/logs')


def trusted_lines(path):
    with path.open(encoding='utf-8', errors='replace') as stream:
        st = os.fstat(stream.fileno())
        if path.is_symlink() or st.st_uid != os.geteuid() or st.st_mode & 0o022 or not stat.S_ISREG(st.st_mode):
            raise ValueError('untrusted-backup-log')
        yield from stream


def snapshots(logs):
    """A local send, an interrupted job or a partial upload cannot qualify."""
    requests = {}
    accepted = {}
    for line in trusted_lines(logs / 'hbrclient.log'):
        if not any(name in line for name in ('CreateSnapshotRequest', 'CreateSnapshotResponse',
                                             'UpdateBackupJobRequest')):
            continue
        try:
            msg = json.JSONDecoder().raw_decode(line.split('msg=', 1)[1])[0]
            direction, payload = msg.split(': ', 1)
            event = json.loads(payload)
            kind = event['@type'].split('.')[-1]
            if kind == 'CreateSnapshotRequest' and direction == '[MQ] msg sent' and event['requestId']:
                requests[event['requestId']] = event
            if kind == 'CreateSnapshotResponse' and direction == '[MQ] msg got' and event['Env'] is None:
                request = requests.pop(event['requestId'])
                accepted[request['jobId']] = request
            if kind == 'UpdateBackupJobRequest' and direction == '[MQ] msg sent' and event['status'] == 'COMPLETE':
                yield accepted.pop(event['jobId'])
        except (KeyError, IndexError, TypeError, AttributeError, ValueError):
            continue


def includes(archive, excluded):
    # Only simple absolute directory exclusions can be checked locally.
    return isinstance(excluded, list) and all(
               isinstance(path, str) and re.fullmatch(r'/[\w/.+-]+', path) and '..' not in Path(path).parts
               and not archive.is_relative_to(path) and not Path(path).is_relative_to(archive)
               for path in excluded)


def completed_scan(logs, snapshot, archive):
    job = snapshot['jobId'] + '_0'
    files = []
    progress = None
    full_scan = recorded = False
    pid = None
    for line in trusted_lines(logs / ('backup_' + snapshot['planId'] + '.log')):
        process = re.search(r'\bpid=(\d+)\b', line)
        if not process:
            continue
        if '--jobid' in line and job in line:
            pid = process[1]
        if process[1] != pid:
            continue
        if 'first target item' in line:
            scope = re.search(r'first target item \[/\], include filter : \[\], exclude filter : \[([^]]*)\]', line)
            full_scan = bool(scope and includes(archive, scope[1].split()))
        if 'file not found when saving file, file=' in line:
            files.append(line.split('file not found when saving file, file=', 1)[1].split(', errR=', 1)[0])
        if 'Report data info' in line:
            recorded = ('BackupSourceId:/ ' in line and 'SnapshotId:' + job + ' ' in line
                        and 'SnapshotHash:' + snapshot['snapshotHash'] in line)
        if 'Succeeded to UpdateSnapshotProgress' in line and 'Percent:100%' in line:
            progress = dict(re.findall(r'(ErrorCount|SkippedFiles|SkippedDirs):(\d+)', line))
        if 'runBackup successful' in line:
            return (full_scan and recorded and
                    progress == dict(ErrorCount='0', SkippedDirs='0', SkippedFiles=str(len(files))) and
                    includes(archive, files))
    return False


def coverage(logs, instance, archive, seal):
    latest = max(archive.stat().st_ctime_ns, *(row[-1] for row in seal.values())) / 1e9
    for job in reversed(list(snapshots(logs))):
        if (job['sourceType'] != 'ECS_FILE' or job['regionId'] != 'cn-hangzhou'
                or job['instanceId'] != instance or job['status'] != 'COMPLETE'
                or job['path'] != '/' or job['include'] or job['errorFile'] or job['isSubSnapshot']
                or not re.fullmatch(r'plan-[a-z0-9]+', job['planId'])
                or not re.fullmatch(r'job-[a-z0-9]+', job['jobId'])
                or not re.fullmatch('[a-f0-9]{64}', job['snapshotHash'])
                or not latest < job['startTime'] <= job['completeTime'] <= time.time()
                or job['retention'] < 1 or job['completeTime'] + 86400 * job['retention'] <= time.time()
                or not includes(archive, json.loads(job['exclude'] or '[]'))):
            continue
        if any(job[k + 'Done'] != job[k + 'Total'] or job[k + 'Total'] <= 0
               for k in ('files', 'dirs', 'items', 'bytes')):
            continue
        if completed_scan(logs, job, archive):
            return job['snapshotHash']
    raise ValueError('waiting-cloud-coverage')
