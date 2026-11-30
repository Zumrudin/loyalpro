#!/usr/bin/env python3
"""Fixed SSH command. No arguments, no arbitrary shell, no raw PM2 output."""
import importlib.util
import json
import os
import pathlib
import pwd
import subprocess
import sys
import time


def main():
    if os.geteuid() != pwd.getpwnam('loyalpro').pw_uid:
        raise RuntimeError('identity')
    spec = importlib.util.spec_from_file_location('preflight', pathlib.Path(__file__).with_name('log-preflight.py'))
    preflight = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(preflight)
    # Never start a new PM2 daemon during monitoring.
    if not pathlib.Path('/srv/loyalpro/.pm2/rpc.sock').exists():
        raise RuntimeError('pm2_unavailable')
    result = subprocess.run(['/usr/bin/env', 'pm2', 'jlist'], capture_output=True, text=True,
        timeout=8, check=True, env={"PATH": "/usr/local/bin:/usr/bin:/bin", "HOME": "/srv/loyalpro",
                                 "PM2_HOME": "/srv/loyalpro/.pm2"})
    processes = [p for p in json.loads(result.stdout) if p.get('name') == 'loyalpro']
    if len(processes) != 1:
        raise RuntimeError('pm2_process')
    p = processes[0]['pm2_env']
    print(json.dumps({'online': p['status'] == 'online', 'restarts': int(p['restart_time']),
        'uptime_seconds': max(0, int(time.time() - p['pm_uptime'] / 1000)),
        'logs_ok': preflight.inspect('/srv/loyalpro/current/backend/logs', os.geteuid())['ok']}))


if __name__ == '__main__':
    try:
        main()
    except Exception:
        print('{"error":"probe_failed"}')
        sys.exit(1)
