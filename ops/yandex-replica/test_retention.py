import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from loyalpro_retention import prune, staging


class Retention(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.state = self.root / 'state'
        self.state.mkdir()
        for folder in ('releases', 'file-snapshots'):
            (self.root / folder).mkdir()

    def version(self, n, files=False):
        folder, prefix = ('file-snapshots', '') if files else ('releases', 'replica-')
        p = self.root / folder / f'{prefix}{n:016x}-{1700000000000000000+n}'
        p.mkdir()
        for name in (['uploads', 'data'] if files else ['backend', 'frontend', 'replica-config']):
            (p / name).mkdir()
        if not files:
            for name in ('backend/server.js', 'frontend/index.html', 'runtime.json'):
                (p / name).touch()
        return p

    def select(self, path, files=False):
        link = self.root / ('files' if files else 'current')
        link.unlink(missing_ok=True)
        link.symlink_to(path)
        key = 'files-hash' if files else 'release-hash'
        (self.state / key).write_text(path.name.removeprefix('replica-')[:16] + '0'*48)

    def test_initial_cleanup_and_successful_rotation(self):
        versions = [self.version(n) for n in range(15)]
        self.select(versions[-1])
        self.assertEqual(prune(self.root, self.state, dry_run=True), 13)
        self.assertTrue(all(p.exists() for p in versions))
        self.assertEqual(prune(self.root, self.state), 13)
        self.assertEqual([p for p in versions if p.exists()], versions[-2:])
        new = self.version(16)
        self.select(new)
        prune(self.root, self.state, previous=versions[-1])
        self.assertEqual(set(new.parent.iterdir()), {new, versions[-1]})
        self.assertEqual(prune(self.root, self.state), 0)

    def test_files_are_independent_and_one_is_kept(self):
        paths = [self.version(1, True)]
        self.select(paths[0], True)
        self.assertEqual(prune(self.root, self.state, files=True), 0)
        paths.extend(self.version(i, True) for i in [2,3])
        self.select(paths[-1], True)
        prune(self.root, self.state, files=True)
        self.assertEqual(set(paths[0].parent.iterdir()), set(paths[1:]))

    def test_ignore_unrelated_entries_and_never_follow_links(self):
        a,b,c = [self.version(i) for i in range(3)]
        self.select(c)
        other = self.root / 'unrelated'
        other.mkdir()
        (a / 'nested').symlink_to(other)
        alias = a.parent / ('replica-'+'a'*16+'-'+'1'*19)
        alias.symlink_to(other)
        (a.parent/'manual').mkdir()
        prune(self.root,self.state)
        self.assertTrue(other.exists() and alias.is_symlink() and (a.parent/'manual').exists())

    def test_guard_invalid_pointer_hash_mount_and_activation(self):
        a,b,c = [self.version(i) for i in range(3)]
        self.assertEqual(prune(self.root,self.state),0)
        self.select(c)
        with patch('loyalpro_retention.mounted_below', return_value=True):
            with self.assertRaises(RuntimeError): prune(self.root,self.state)
        with patch('loyalpro_retention.ACTIVE', c):
            with self.assertRaises(RuntimeError): prune(self.root,self.state)
        (self.state/'release-hash').write_text('0'*64)
        with self.assertRaises(RuntimeError): prune(self.root,self.state)
        self.assertTrue(a.exists() and b.exists() and c.exists())

    def test_failed_stage_never_replaces_previous(self):
        a,b = self.version(1),self.version(2)
        self.select(b)
        failed = b.parent / ('replica-'+'a'*16+'-'+'8'*19)
        with self.assertRaises(ValueError):
            with staging(failed, self.root/'current'):
                raise ValueError()
        self.assertFalse(failed.exists())
        self.assertTrue(a.exists() and b.exists())
        with self.assertRaises(ValueError):
            with staging(failed, self.root/'current'):
                self.select(failed)
                raise ValueError()
        self.assertTrue(failed.exists())

    def test_preserve_last_known_good_across_partial_or_reordered_generations(self):
        a,b,c = [self.version(i) for i in range(3)]
        self.select(b)
        prune(self.root,self.state,previous=a)
        self.assertTrue(a.exists() and b.exists())
        self.assertFalse(c.exists())
        self.assertEqual(prune(self.root,self.state),0)
