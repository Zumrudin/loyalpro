import importlib.util
import json
import os
import pathlib
import tempfile
import unittest
from unittest.mock import patch

HERE = pathlib.Path(__file__).parent


def load(name, filename):
    spec = importlib.util.spec_from_file_location(name, HERE / filename)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


observer = load('observer', 'observer.py')
preflight = load('preflight', 'log-preflight.py')


def sample(home=200, api=401, restarts=10, logs_ok=True):
    return dict(home=home, api=api, probe=dict(online=True, restarts=restarts, logs_ok=logs_ok))


class ObserverTests(unittest.TestCase):
    def test_transient_failure_does_not_alert(self):
        state, event, _ = observer.assess({}, sample(home=502), 1000)
        self.assertIsNone(event)
        _, event, _ = observer.assess(state, sample(), 1060)
        self.assertIsNone(event)

    def test_outage_and_recovery_require_two_samples(self):
        state, _, _ = observer.assess({}, sample(home=502), 1000)
        state, event, codes = observer.assess(state, sample(home=502), 1060)
        self.assertEqual(event['kind'], 'outage')
        self.assertEqual(codes, ['https_unavailable'])
        saved, sent = [], []
        state = observer.deliver(state, event, lambda s: saved.append(dict(s)), sent.append)
        self.assertEqual(saved[0]['delivery'], 'reserved')
        self.assertEqual(len(sent), 1)
        state, event, _ = observer.assess(state, sample(home=502), 1120)
        self.assertIsNone(event)
        state, event, _ = observer.assess(state, sample(), 1180)
        self.assertIsNone(event)
        _, event, _ = observer.assess(state, sample(), 1240)
        self.assertEqual(event['kind'], 'recovery')

    def test_unknown_delivery_is_not_replayed(self):
        def fail(_):
            raise TimeoutError('secret URL')
        state = observer.deliver({'candidate': False, 'count': 2, 'checked_at': 1000},
            dict(kind='outage', codes=['https_unavailable'], at=1000), lambda _: None, fail)
        self.assertEqual(state['delivery'], 'unknown')
        _, event, _ = observer.assess(state, sample(home=502), 1060)
        self.assertIsNone(event)

    def test_reservation_survives_process_crash(self):
        state = dict(phase='outage', delivery='reserved', candidate=False, count=2, checked_at=1000)
        _, event, _ = observer.assess(state, sample(home=502), 1060)
        self.assertIsNone(event)

    def test_restart_growth_and_reset(self):
        state, _, _ = observer.assess({}, sample(restarts=10), 1000)
        state, _, codes = observer.assess(state, sample(restarts=13), 1060)
        self.assertIn('restart_loop', codes)
        _, _, codes = observer.assess(state, sample(restarts=0), 1120)
        self.assertNotIn('restart_loop', codes)

    def test_restart_window_expires(self):
        state, _, _ = observer.assess({}, sample(restarts=10), 1000)
        _, _, codes = observer.assess(state, sample(restarts=30), 1400)
        self.assertNotIn('restart_loop', codes)

    def test_missing_tick_breaks_confirmation(self):
        state, _, _ = observer.assess({}, sample(home=502), 1000)
        _, event, _ = observer.assess(state, sample(home=502), 1400)
        self.assertIsNone(event)

    def test_ssh_failure_and_permissions_and_api(self):
        bad = sample(api=200, logs_ok=False)
        _, _, codes = observer.assess({}, bad, 1000)
        self.assertIn('log_permissions', codes)
        self.assertIn('api_unexpected_status', codes)
        bad['probe'] = None
        _, _, codes = observer.assess({}, bad, 1000)
        self.assertIn('runtime_probe_unavailable', codes)

    def test_observation_only_does_not_consume_alert(self):
        state, _, _ = observer.assess({}, sample(home=502), 1000)
        state, event, _ = observer.assess(state, sample(home=502), 1060)
        self.assertIsNotNone(event)
        _, event, _ = observer.assess(state, sample(home=502), 1120)
        self.assertIsNotNone(event)

    def test_https_config_rejects_unsafe_origin(self):
        for value in ['http://example.com', 'https://user:pass@example.com',
                      'https://example.com/?token=secret', 'https://example.com/other']:
            with self.assertRaises(ValueError):
                observer.https_url(value, origin=True)

    def test_state_written_privately(self):
        with tempfile.TemporaryDirectory() as d:
            p = pathlib.Path(d) / 'state.json'
            observer.save(p, {'phase': 'healthy'})
            self.assertEqual(json.loads(p.read_text()), {'phase': 'healthy'})
            self.assertEqual(p.stat().st_mode & 0o777, 0o600)


class PreflightTests(unittest.TestCase):
    def test_write_access_denied_fails(self):
        with tempfile.TemporaryDirectory() as d:
            (pathlib.Path(d) / 'synthetic.log').touch()
            with patch.object(preflight.os, 'access', return_value=False):
                result = preflight.inspect(d, os.geteuid())
            self.assertFalse(result['ok'])
            self.assertEqual(result['failures']['writable'], 1)

    def test_owned_directory_and_regular_files_pass(self):
        with tempfile.TemporaryDirectory() as d:
            (pathlib.Path(d) / 'synthetic.log').touch()
            self.assertTrue(preflight.inspect(d, os.geteuid())['ok'])

    def test_wrong_owner_including_rotation_metadata_fails(self):
        with tempfile.TemporaryDirectory() as d:
            (pathlib.Path(d) / '.synthetic-audit.json').touch()
            result = preflight.inspect(d, os.geteuid() + 1)
            self.assertFalse(result['ok'])
            self.assertEqual(result['failures']['owner'], 1)

    def test_symlinks_not_followed(self):
        with tempfile.TemporaryDirectory() as d:
            (pathlib.Path(d) / 'synthetic.log').symlink_to('/etc/passwd')
            result = preflight.inspect(d, os.geteuid())
            self.assertFalse(result['ok'])
            self.assertEqual(result['failures']['unsafe_entry'], 1)

    def test_missing_directory_fails_closed(self):
        with tempfile.TemporaryDirectory() as d:
            self.assertFalse(preflight.inspect(pathlib.Path(d) / 'missing', os.geteuid())['ok'])


if __name__ == '__main__':
    unittest.main()
