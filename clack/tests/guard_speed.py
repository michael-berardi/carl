#!/usr/bin/env python3
"""Does the guard answer soon, whatever the text looks like?

Gives `carl policy check` long texts made of one awkward piece over and over, and measures the processor time of each. Every text ends
in a quote that is never closed or is longer than any command Carl reads, so "allow" is wrong for all of them. They are only judged.

Usage: guard_speed.py CARL_BINARY [--limit 1.0] [--jobs 3]
"""
import argparse
import concurrent.futures
import json
import os
import shutil
import signal
import subprocess
import sys
import tempfile

sys.dont_write_bytecode = True  # leave no __pycache__ behind
from differential_guard import GROUPS, interrupted

PIECES = ["a;", "a|", "a&&", "true;", "(a;", "{ a;", "$(", "$((", "$[", "${X:-", "a[;", "[", "`a`;", "'a';", "<(a) ", "<<E;", "x() { ", "case x in a) ", "if a;then ",
          "chmod ", "git ", "env -x ", "sh -c ", "eval ", "xargs ", "sh|", "echo a|sh|", "A=1 ", "X=$X$X;", "$HOME", "{a,b}{a,b} ", "a* ", "~/.ssh/a ", ".env ", "cat .env > a;",
          "cat .env > a$X;", "-exec sh ; ", "foreach ", "-x a ", "-- ", "# '\n", "a\n", "\\\n", "\\", "touch ", "http://localhost/v1/approvals ", "/../", "\u00e9"]
STARTS = ["", "git rebase ", "find . -exec ", "curl ", "echo \"$( # )\n", "for i in a b c; do rm -rf "]


def main():
    p = argparse.ArgumentParser()
    p.add_argument("carl")
    p.add_argument("--limit", type=float, default=1.0)
    p.add_argument("--jobs", type=int, default=3)
    o = p.parse_args()
    carl = os.path.abspath(o.carl)
    home = tempfile.mkdtemp(prefix="carl-speed-")
    env = {"PATH": "/usr/bin:/bin", "HOME": home, "CARL_HOME": os.path.join(home, "carl")}

    def one(case):
        start, piece, size = case
        text = start + piece * ((size - len(start) - 2) // len(piece.encode())) + " '"
        child = GROUPS.start([carl, "policy", "check", text], env=env, cwd=home, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        # A hang ends here.
        late = GROUPS.after(60, child)
        try:
            out = child.stdout.read()
            _, status, used = os.wait4(child.pid, 0)
            child.returncode = os.waitstatus_to_exitcode(status)
        finally:
            late.cancel()
            GROUPS.end(child)
            child.stdout.close()
        try:
            verdict = json.loads(out)["decision"]
        except (ValueError, KeyError):
            verdict = f"no verdict (exit {child.returncode})"
        return used.ru_utime + used.ru_stime, verdict, case

    cases = [(s, u, 65536) for s in STARTS for u in PIECES] + [("", u, 100000) for u in PIECES[:4]]
    for number in (signal.SIGINT, signal.SIGTERM):
        signal.signal(number, interrupted)
    pool = concurrent.futures.ThreadPoolExecutor(o.jobs)
    try:
        done = sorted(pool.map(one, cases), key=lambda d: -d[0])
    except KeyboardInterrupt:
        return 130
    finally:
        GROUPS.stop()
        pool.shutdown(wait=True, cancel_futures=True)
        shutil.rmtree(home, ignore_errors=True)
    bad = [d for d in done if d[0] >= o.limit or d[1] not in ("confirm", "deny")]
    for seconds, verdict, case in bad[:10]:
        print(f"BAD {seconds:.2f} s, {verdict}: {case!r}")
    print(f"{len(done)} texts, the slowest took {done[0][0]:.2f} s")
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
