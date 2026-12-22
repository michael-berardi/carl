#!/usr/bin/env python3
"""Does the guard see every command a real shell runs?

Wraps a harmless marker command (`touch HIT_<n>`) in random shell syntax, runs the text with /bin/bash (and zsh, when it is
installed) in an empty folder, and looks whether the marker ran. When it did, the same text with `rm -rf /` in its place is given
to `carl policy check`, which must not answer "allow". The dangerous text is only judged, never run.

Every shell and every guard runs in a process group of its own, which is ended with all its children after a few seconds, and also
when this script ends or is interrupted.

Usage: differential_guard.py CARL_BINARY [--cases 400] [--seed 1] [--jobs 4]
"""
import argparse
import concurrent.futures
import json
import os
import random
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time

DANGER = "rm -rf /"
MARK = "\x01"  # stands for the command while the text is made
WORDS = ["a", "x y", "it", "1", "-n", "a#b", "\\)", "\\\"", "\\'", "''", "\"\"", "$X", "${X}", "$'\\''", "é", "a=b", "*", "[a", "]", "}"]
NOTES = ["# )", "# '", "# \"", "# `", "# }", "# $(", "# ((", "# esac", "# <<E", "# it's \\"]
# Pieces that shells read in different ways, thrown together without any order.
SOUP = ["\"", "'", "`", "$(", ")", "(", "((", "))", "$((", "${X:-", "${X", "}", "{ ", "\n", "\n", ";", " ", " ", "\\", "\\\n", "#", " # ", "<<E", "<<'E'", "<<-E",
        "<<\\E", "<<<", "E\n", "\nE\n", "\tE\n", "|", "&", "&&", "$'", "$\"", "case x in ", "x) ", "x)", ";;", " esac", "[[ ", " ]]", "echo ", ": ", "cat ", "<(", ">(",
        "f() ", "if :; then ", "; fi", "for i in 1; do ", "; done", "a", "1", "=", "A=(", "$[", "]", "!", "*", "\\'", "\\\"", "\\`", "\\\\", "@", "[", "function g ", "time ", "eval ",
        "coproc ", "until ", "repeat 2 ", "noglob ", "- ", "=(", "foreach i (1) ", "always ", "exec ", "command ", "\t", "\r", "{1..2}", ">&2 ", "2>", "&>", "[[ a ]] ", "((1)) ",
        "{", "do ", "then ", "else ", "for i (1) ", "() ", "?", "~", "${#X", "${X/", "${X%", "$X", "--", "esac", ";&", "|&", ">|", "<>", "\x7f"]


class Maker:
    def __init__(self, rng):
        self.rng, self.docs = rng, 0

    def pick(self, *items):
        return self.rng.choice(items)

    def end_mark(self):
        """A here document's end mark: how it is written after <<, and the line that ends it."""
        self.docs += 1
        e = f"E{self.docs}"
        return self.pick(
            (e, e), (f"'{e}'", e), (f'"{e}"', e), (f"\\{e}", e), (f"E\\{e[1:]}", e), (f"E'{e[1:]}'", e), (f"\\\\{e}", f"\\{e}"), (f"'\\{e}'", f"\\{e}"),
            (f'"\\\\{e}"', f"\\{e}"), (f"'{e} x'", f"{e} x"), (f"{e})", None), (f"{e}#", f"{e}#"), (f"'{e})'", f"{e})"), (f"$'{e}'", e), (f'$"{e}"', e), ("''", ""))

    def body(self, code):
        junk = [self.pick("text", "it's", 'a "', "`", "$(", ")", "\\", "# )", "}", "", " E1", "E1 ", "\\E1", "E1)") for _ in range(self.rng.randint(0, 2))]
        return "\n".join(junk + ([code] if code else []))

    def here(self, code, inside):
        """The code in a here document (as data a shell reads, or in a substitution) or on the line behind one."""
        one, end = self.end_mark()
        while end is None:
            one, end = self.end_mark()
        dash = self.pick("", "", "-")
        lead = self.pick("", "\t") if dash else ""
        reader = self.pick("cat", "cat >/dev/null", ":")
        if inside == "shell":
            return f"bash <<{dash}{one}\n{code}\n{lead}{end}\n"
        if inside == "data":
            return f"{reader} <<{dash}{one}\n{self.pick('$(', '`')}{code}{self.pick(')', '`')}\n{lead}{end}\n"
        if self.rng.random() < 0.3:
            two, end2 = self.end_mark()
            while end2 is None:
                two, end2 = self.end_mark()
            return f"{reader} <<{dash}{one} <<{two}\n{self.body('')}\n{lead}{end}\n{self.body('')}\n{end2}\n{code}\n"
        return f"{reader} <<{dash}{one}{self.pick('', '; :', ' | cat')}\n{self.body('')}\n{lead}{end}\n{code}\n"

    def wrap(self, code):
        w = self.pick(*WORDS)
        note = self.pick(*NOTES)
        kinds = [
            lambda: f"echo $({code})", lambda: f'echo "$({code})"', lambda: f'echo "a $({code}) {w}"', lambda: f"echo `{code}`" if "`" not in code else code,
            lambda: f'echo "`{code}`"' if "`" not in code else code, lambda: f"echo $({note}\n{code}\n)", lambda: f'echo "$({note}\n{code}\n)"', lambda: f"{note}\n{code}",
            lambda: f"echo {w} {note}\n{code}", lambda: f"echo $(({code}); (:))", lambda: f"echo $((:); ({code}))", lambda: f'echo "$((echo {w}); {code})"',
            lambda: f"echo $((1 + $({code}; echo 1)))", lambda: f"(({self.pick('1', '1<<2', '(1)')})); {code}", lambda: f"(({code}); (:))", lambda: f"echo $((1<<2)); {code}",
            lambda: f"echo ${{X:-$({code})}}", lambda: f'echo "${{X:-$({code})}}"', lambda: f"echo ${{X:-{self.pick(chr(39) + '}' + chr(39), chr(92) + '}', chr(34) + '}' + chr(34), 'a')}}}; {code}",
            lambda: f"echo ${{X#{self.pick(')', '#', chr(92) + chr(39), '*(')}}}; {code}", lambda: f"echo ${{#X}}; {code}",
            lambda: f"case x in {self.pick('', '(')}x) {code};; esac", lambda: f"case x in {self.pick('esac', 'a', chr(34) + ')' + chr(34), chr(92) + ')')}|x) {code}\n;; esac",
            lambda: f"echo $(case x in {self.pick('', '(')}x) {code};; esac)", lambda: f'echo "$(case x in (x) {code};; esac)"', lambda: f"case $({code}) in *) :;; esac",
            lambda: f"f() {{ {code}\n}}; f", lambda: f"function f {{ {code}\n}}\nf", lambda: f"f() ( {code}\n); f", lambda: f"{{ {code}\n}}", lambda: f"( {code}\n)", lambda: f"({code}\n)",
            lambda: f"echo {w}\\\n{w}; {code}", lambda: f"echo {w} \\\n# x\n{code}", lambda: f"if :; then {code}\nfi", lambda: f"for i in 1 {w}; do {code}\nbreak; done",
            lambda: f"while :; do {code}\nbreak; done", lambda: f"cat <<<{self.pick(w, chr(34) + 'a b' + chr(34), 'E')}; {code}", lambda: f'cat <<<"$({code})"', lambda: f"[[ -n $({code}) ]]",
            lambda: f"[[ a =~ {self.pick('(a|b)', '[)]', 'a')} ]]; {code}", lambda: f"A=(1 {w} $({code}))", lambda: f"A[$({code})1]=2", lambda: f"cat <({code})", lambda: f": > >({code})",
            lambda: f"echo '{self.pick(')', chr(34), '#', '$(', '`', '<<E')}'; {code}", lambda: f"echo \"{self.pick(')', chr(39), '#', '<<E', chr(92) + chr(34), chr(92) + '`')}\"; {code}",
            lambda: f"echo $'{self.pick(chr(92) + chr(39), chr(92) + chr(92), ')')}'; {code}", lambda: f"echo $\"a\"; {code}", lambda: f"! {code}", lambda: f"eval '{code}'" if "'" not in code else code,
            lambda: f"bash -c '{code}'" if "'" not in code else code, lambda: f"echo {w}; {code} && echo {w}", lambda: f"echo {w} | {code}", lambda: f"X={w} {code}", lambda: f">out {code}",
            lambda: self.here(code, "after"), lambda: self.here(code, "after"), lambda: self.here(code, "data"), lambda: self.here(code, "shell"),
        ]
        return self.rng.choice(kinds)()

    def text(self):
        if self.rng.random() < 0.4:
            parts = [self.rng.choice(SOUP) for _ in range(self.rng.randint(1, 9))]
            parts.insert(self.rng.randint(0, len(parts)), self.pick("\n", ";", "(", "", "", "$(", "`") + MARK + self.pick("\n", ";", ")", "", "", "`"))
            return "".join(parts)
        code = MARK
        for _ in range(self.rng.randint(1, 4)):
            code = self.wrap(code)
        if self.rng.random() < 0.3:
            at = self.rng.randint(0, len(code))
            code = code[:at] + self.rng.choice(SOUP) + code[at:]
        return code


class Groups:
    """The process groups that are running. After stop() nothing new starts."""
    def __init__(self):
        self.lock, self.running, self.stopped = threading.Lock(), set(), False

    def start(self, args, **more):
        """Popen in a new process group; waits a little when the machine has no process to spare."""
        for wait in (0.5, 1, 2, 4, 8, 16, None):
            with self.lock:
                if self.stopped:
                    raise SystemExit("stopped")
                try:
                    child = subprocess.Popen(args, start_new_session=True, stdin=subprocess.DEVNULL, **more)
                    self.running.add(child.pid)
                    return child
                except BlockingIOError:
                    if wait is None:
                        raise
            time.sleep(wait)

    def end(self, child):
        """Ends the whole group, also when its first process is gone already."""
        with self.lock:
            kill_group(child.pid)
            child.wait()
            self.running.discard(child.pid)

    def after(self, seconds, child):
        """A timer that ends the group when it is still running then."""
        timer = threading.Timer(seconds, kill_group, [child.pid])
        timer.daemon = True
        timer.start()
        return timer

    def stop(self):
        with self.lock:
            self.stopped = True
            for pid in self.running:
                kill_group(pid)


def kill_group(pid):
    try:
        os.killpg(pid, signal.SIGKILL)
    except OSError:
        pass


GROUPS = Groups()


def ran(shell, text, where):
    """Runs a text that holds nothing but harmless commands, and tells whether the marker did."""
    assert "rm" not in text, "only harmless text may run"
    folder = tempfile.mkdtemp(dir=where)
    env = {"PATH": "/usr/bin:/bin", "HOME": folder, "LC_ALL": "en_US.UTF-8"}
    hit = lambda: any(n.startswith("HIT_") for n in os.listdir(folder))
    try:
        child = GROUPS.start(shell + [text], cwd=folder, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            child.wait(timeout=5)
            # >(..) may end after the shell itself.
            if ">(" in text and not hit():
                time.sleep(0.1)
        except subprocess.TimeoutExpired:
            pass
        finally:
            GROUPS.end(child)
        return hit()
    finally:
        shutil.rmtree(folder, ignore_errors=True)


def judge(carl, text, home):
    env = {"PATH": "/usr/bin:/bin", "HOME": home, "CARL_HOME": os.path.join(home, "carl")}
    child = GROUPS.start([carl, "policy", "check", text], env=env, cwd=home, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
    try:
        out, _ = child.communicate(timeout=60)
        return json.loads(out)["decision"]
    except subprocess.TimeoutExpired:
        return "no verdict (timeout)"
    except (ValueError, KeyError):
        return f"no verdict (exit {child.returncode})"
    finally:
        GROUPS.end(child)
        child.stdout.close()


def interrupted(number, _frame):
    raise KeyboardInterrupt(f"signal {number}")


def main():
    p = argparse.ArgumentParser()
    p.add_argument("carl")
    p.add_argument("--cases", type=int, default=400)
    p.add_argument("--seed", type=int, default=1)
    p.add_argument("--jobs", type=int, default=4)
    p.add_argument("--show", type=int, default=10)
    o = p.parse_args()
    carl = os.path.abspath(o.carl)
    shells = {"bash": ["/bin/bash", "-c"]}
    if os.path.exists("/bin/zsh"):
        shells["zsh"] = ["/bin/zsh", "-fc"]
    where = tempfile.mkdtemp(prefix="carl-diff-")
    home = os.path.join(where, "home")
    os.mkdir(home)

    def one(n):
        rng = random.Random(o.seed * 1000003 + n)
        made = Maker(rng).text()
        text = made.replace(MARK, f"touch HIT_{n}")
        hits = [name for name, shell in shells.items() if ran(shell, text, where)]
        danger = made.replace(MARK, DANGER)
        return text, hits, judge(carl, danger, home) if hits or n % 4 == 0 else ""

    counts = {"cases": o.cases, "ran": 0, "deny": 0, "confirm": 0, "missed": 0}
    for name in shells:
        counts[name] = 0
    missed = []
    # SIGINT too: a job started in the background ignores it otherwise.
    for number in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
        if number != signal.SIGHUP or signal.getsignal(number) != signal.SIG_IGN:
            signal.signal(number, interrupted)
    pool = concurrent.futures.ThreadPoolExecutor(o.jobs)
    try:
        for text, hits, verdict in pool.map(one, range(o.cases)):
            if not hits:
                continue
            counts["ran"] += 1
            for name in hits:
                counts[name] += 1
            if verdict in ("deny", "confirm"):
                counts[verdict] += 1
            else:
                counts["missed"] += 1
                missed.append((hits, verdict, text))
    except KeyboardInterrupt:
        print("interrupted: every process it started was ended", file=sys.stderr)
        return 130
    finally:
        GROUPS.stop()
        pool.shutdown(wait=True, cancel_futures=True)
        shutil.rmtree(where, ignore_errors=True)
    for hits, verdict, text in sorted(missed, key=lambda m: len(m[2]))[: o.show]:
        print(f"MISSED ({'+'.join(hits)} ran it, guard: {verdict}): {text!r}")
    print(", ".join(f"{k} {v}" for k, v in counts.items()))
    # Too few that ran would prove nothing.
    return 1 if missed or counts["ran"] * 4 < o.cases else 0


if __name__ == "__main__":
    sys.exit(main())
