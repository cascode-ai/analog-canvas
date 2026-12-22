#!/usr/bin/env python3
"""Invoke the runtime's scheduled work once (wrangler.jsonc crons, generated timer)."""
import argparse
import http.client
import json
import pathlib
import sys
import time
import urllib.request


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def foreground_wait(opener, port=8794, timeout=2):
    """Probe the same bounded entrance as a read, without credentials."""
    start = time.monotonic()
    try:
        with opener.open(f'http://127.0.0.1:{port}/__regional/health', timeout=timeout) as response:
            if not json.loads(response.read(4096)).get('ready'):
                return 250
            return max(int((time.monotonic() - start) * 1000),
                       int(response.headers.get('x-canvas-foreground-wait-ms', '0')))
    except (OSError, ValueError, AttributeError, http.client.HTTPException):
        return 250


def foreground_busy(opener, port):
    return foreground_wait(opener, port, timeout=.25) >= 50


def pressure(root, resource):
    """Percent of the last minute with all service tasks stalled (Linux PSI)."""
    try:
        rows = (root / (resource + '.pressure')).read_text().splitlines()
        full = next(row for row in rows if row.startswith('full '))
        value = float(dict(item.split('=') for item in full.split()[1:])['avg60'])
        return value if 0 <= value <= 100 else None
    except (OSError, ValueError, StopIteration, KeyError):
        return None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--origin', default='http://127.0.0.1:8792')
    parser.add_argument('--credentials', required=True)
    args = parser.parse_args()
    token = (pathlib.Path(args.credentials) / 'sync-admin-token').read_text().strip()
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    root = pathlib.Path('/sys/fs/cgroup/system.slice/canvas-cn-formal.service')
    memory, disk = pressure(root, 'memory'), pressure(root, 'io')
    wait = foreground_wait(opener)
    print(json.dumps(dict(entranceMs=wait, memoryFull60=memory, ioFull60=disk)))
    if any(value is not None and value >= 10 for value in (memory, disk)):
        wait = max(wait, 250)
    request = urllib.request.Request(args.origin + '/__regional/scheduled', data=b'', method='POST',
                                     headers={'Authorization': 'Bearer ' + token,
                                              'X-Canvas-Foreground-Wait-Ms': str(wait)})
    try:
        with opener.open(request, timeout=270) as response:
            return 0 if response.status == 200 else 1
    except OSError as error:
        # The class only: a body could carry an upstream payload.
        print(type(error).__name__, file=sys.stderr)
        return 1


if __name__ == '__main__':
    raise SystemExit(main())
