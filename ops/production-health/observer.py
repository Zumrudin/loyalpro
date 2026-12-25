#!/usr/bin/env python3
"""Independent HTTPS + restricted SSH monitor; no application imports or DB.

Outbound alerts are disabled unless explicitly configured. Webhook consumers
receive only fixed technical codes, event ID and time, never response bodies.
"""
import hashlib
import json
import os
import pathlib
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def https_url(value, origin=False):
    u = urllib.parse.urlsplit(value)
    if u.scheme != 'https' or not u.hostname or u.username or u.password or u.fragment:
        raise ValueError('config')
    if origin and (u.path not in ('', '/') or u.query):
        raise ValueError('config')
    return value.rstrip('/') if origin else value


def http_status(url):
    try:
        with urllib.request.build_opener(NoRedirect).open(url, timeout=8) as response:
            return response.status
    except urllib.error.HTTPError as e:
        e.close()
        return e.code
    except Exception:
        return 0


def assess(state, sample, now):
    state = dict(state or {})
    history = [s for s in state.get('history', []) if 0 <= now - s['at'] <= 300]
    codes = []
    if sample['home'] != 200:
        codes.append('https_unavailable')
    if sample['api'] != 401:
        codes.append('api_unexpected_status')
    probe = sample.get('probe')
    if probe is None:
        codes.append('runtime_probe_unavailable')
    else:
        if not probe['online']:
            codes.append('process_offline')
        if not probe['logs_ok']:
            codes.append('log_permissions')
        # Counter reset starts a new baseline. Sum only increments, not uptime.
        if history and probe['restarts'] < history[-1]['restarts']:
            history = []
        history.append({'at': now, 'restarts': probe['restarts']})
        if len(history) > 1 and history[-1]['restarts'] - history[0]['restarts'] >= 3:
            codes.append('restart_loop')
    healthy = not codes
    same = state.get('candidate') == healthy
    # Missing timer ticks must not count as consecutive confirmation.
    same = same and 0 <= now - state.get('checked_at', 0) <= 150
    count = state.get('count', 0) + 1 if same else 1
    state.update(history=history[-10:], candidate=healthy, count=min(count, 2), checked_at=now)
    event = None
    phase = state.get('phase', 'healthy')
    if count >= 2 and ((not healthy and phase == 'healthy') or (healthy and phase == 'outage')):
        event = {'kind': 'recovery' if healthy else 'outage', 'codes': codes, 'at': now}
    return state, event, codes


def save(path, state):
    tmp = path.with_suffix('.next')
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, 'w') as f:
        json.dump(state, f)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path)
    directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(directory)
    finally:
        os.close(directory)


def deliver(state, event, persist, send):
    """Reserve before POST: ambiguous network failures never cause blind retries."""
    state = dict(state)
    event = dict(event)
    event['id'] = hashlib.sha256(json.dumps(event, sort_keys=True).encode()).hexdigest()[:24]
    state.update(phase='healthy' if event['kind'] == 'recovery' else 'outage',
                 delivery='reserved', event_id=event['id'])
    persist(state)
    try:
        send(event)
        state['delivery'] = 'confirmed'
    except Exception:
        state['delivery'] = 'unknown'
    persist(state)
    return state


def main():
    config_path = pathlib.Path(sys.argv[1] if len(sys.argv) == 2 else '/etc/loyalpro/production-health.json')
    cfg = json.loads(config_path.read_text())
    origin = https_url(cfg['origin'], origin=True)
    enabled = cfg.get('delivery_enabled') is True
    webhook = https_url(cfg['webhook']) if enabled else None
    state_path = pathlib.Path('/var/lib/loyalpro-production-health/state.json')
    try:
        state = json.loads(state_path.read_text())
    except FileNotFoundError:
        state = {}
    # Config is trusted, installed root-owned; destination/identity are not input
    # from HTTP. SSH config pins host, user, key, known_hosts and BatchMode.
    probe = None
    try:
        r = subprocess.run(['/usr/bin/ssh', '-F', '/etc/loyalpro/production-health.ssh',
                            'loyalpro-health'], capture_output=True, text=True, timeout=12, check=True)
        p = json.loads(r.stdout)
        if (type(p['online']) is bool and type(p['logs_ok']) is bool
                and type(p['restarts']) is int and p['restarts'] >= 0):
            probe = p
    except Exception:
        pass
    sample = {'home': http_status(origin + '/'), 'api': http_status(origin + '/api/clients'), 'probe': probe}
    state, event, codes = assess(state, sample, int(time.time()))
    persist = lambda value: save(state_path, value)
    if event and enabled:
        def send(payload):
            headers = {'Content-Type': 'application/json', 'Idempotency-Key': payload['id']}
            if cfg.get('webhook_bearer'):
                headers['Authorization'] = 'Bearer ' + cfg['webhook_bearer']
            req = urllib.request.Request(webhook, data=json.dumps(payload).encode(), headers=headers, method='POST')
            with urllib.request.build_opener(NoRedirect).open(req, timeout=8) as response:
                if not 200 <= response.status < 300:
                    raise RuntimeError('delivery')
        state = deliver(state, event, persist, send)
    else:
        persist(state)
    print(json.dumps({'healthy': not codes, 'codes': codes, 'delivery_enabled': enabled,
                      'delivery': state.get('delivery', 'none')}))
    return 1 if codes or state.get('delivery') in ('unknown', 'reserved') else 0


if __name__ == '__main__':
    try:
        sys.exit(main())
    except Exception:
        print('{"error":"observer_failed"}')
        sys.exit(1)
