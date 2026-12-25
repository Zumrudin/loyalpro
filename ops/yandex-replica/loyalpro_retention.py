"""Retention for the standby only. Caller holds the replica sync lock."""
import re
import shutil
from contextlib import contextmanager
from pathlib import Path

ACTIVE = Path('/etc/loyalpro-replica/ACTIVE')


def mounted_below(path):
    with open('/proc/self/mountinfo') as mounts:
        return any(Path(row.split()[4]).is_relative_to(path) for row in mounts)


def check_standby():
    if ACTIVE.exists() or ACTIVE.is_symlink():
        raise RuntimeError('Active node: pruning refused')


def remove(path):
    check_standby()
    if not shutil.rmtree.avoids_symlink_attacks or mounted_below(path):
        raise RuntimeError('Unsafe removal target')
    shutil.rmtree(path)


@contextmanager
def staging(path, link):
    """Only clean up a newly allocated staging directory before publication."""
    check_standby()
    path.mkdir()
    try:
        yield
    except BaseException:
        if link.resolve() != path:
            remove(path)
        raise


def prune(base, state, *, files=False, previous=None, dry_run=False):
    check_standby()
    folder = base / ('file-snapshots' if files else 'releases')
    link = base / ('files' if files else 'current')
    marker = state / ('files-hash' if files else 'release-hash')
    if not link.is_symlink():
        return 0
    if folder.resolve(strict=True) != folder:
        raise RuntimeError('Unexpected replica directory')
    pattern = re.compile(('' if files else 'replica-') + r'([a-f0-9]{16})-([0-9]{19})')
    versions = {p: m for p in folder.iterdir() if (m := pattern.fullmatch(p.name))
                and not p.is_symlink() and p.is_dir()}
    current = link.readlink()
    digest = marker.read_text().strip()
    if (current not in versions or not re.fullmatch('[a-f0-9]{64}', digest)
            or versions[current][1] != digest[:16]):
        raise RuntimeError('Replica link and manifest disagree')
    required = ('uploads', 'data') if files else (
        'backend/server.js', 'frontend/index.html', 'runtime.json', 'replica-config')

    def complete(path):
        return all((path / name).exists() for name in required)

    if not complete(current):
        raise RuntimeError('Incomplete current replica')
    if len(versions) <= 2:
        return 0
    if previous is None:
        # Legacy directories have no success marker. Ignore newer interrupted transfers.
        older = [p for p in versions if versions[p][2] < versions[current][2] and complete(p)]
        previous = max(older, key=lambda p: versions[p][2], default=None)
    if previous not in versions or previous == current or not complete(previous):
        raise RuntimeError('No verified predecessor')
    expired = versions.keys() - {current, previous}
    if any(mounted_below(p) for p in expired):
        raise RuntimeError('Nested mount in replica')
    if not dry_run:
        for path in sorted(expired, key=lambda p: versions[p][2]):
            if link.readlink() != current or not complete(previous) or not complete(current):
                raise RuntimeError('Replica changed while pruning')
            remove(path)
    return len(expired)
