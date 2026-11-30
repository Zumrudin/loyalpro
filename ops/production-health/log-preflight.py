#!/usr/bin/env python3
"""Run as loyalpro. Read-only; never repairs ownership or prints filenames."""
import json
import os
import pathlib
import pwd
import stat
import sys


def inspect(directory, uid):
    failures = {"directory": 0, "owner": 0, "writable": 0, "unsafe_entry": 0}
    try:
        directory = pathlib.Path(directory).resolve(strict=True)
        s = directory.stat()
        if not stat.S_ISDIR(s.st_mode) or s.st_uid != uid or not os.access(directory, os.W_OK | os.X_OK):
            failures["directory"] += 1
        for p in directory.iterdir():
            s = p.lstat()
            if not stat.S_ISREG(s.st_mode):
                failures["unsafe_entry"] += 1
                continue
            failures["owner"] += int(s.st_uid != uid)
            failures["writable"] += int(not os.access(p, os.W_OK))
    except OSError:
        failures["directory"] += 1
    return {"ok": not any(failures.values()), "failures": failures}


if __name__ == "__main__":
    uid = pwd.getpwnam("loyalpro").pw_uid
    if os.geteuid() != uid:
        print('{"ok":false,"error":"must_run_as_loyalpro"}')
        sys.exit(1)
    root = pathlib.Path(sys.argv[1] if len(sys.argv) == 2 else "/srv/loyalpro/current")
    result = inspect(root / "backend/logs", uid)
    print(json.dumps(result))
    sys.exit(0 if result["ok"] else 1)
