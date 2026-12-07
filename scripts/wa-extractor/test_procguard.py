"""Tests for the worker's program lock. The guard cannot be removed once
installed, so each case runs in its own isolated interpreter (python -I)
that installs it the way worker.py's main does; this test process stays
unguarded (the server must still start the worker: test_e2e covers
that).
"""

from __future__ import annotations

import os
import subprocess
import sys
import textwrap

HERE = os.path.dirname(os.path.abspath(__file__))

# Install exactly as the worker does: by running worker.main's guard
# lines, read from worker.py, so removing them there fails these tests.
PRELUDE = f"""
import sys
sys.path.insert(0, {HERE!r})
import worker, procguard, inspect
src = inspect.getsource(worker.main)
lines = [l.strip() for l in src.splitlines() if l.strip().endswith(".install()")
         or ".install()  #" in l]
for line in lines:
    exec(line.split("#")[0], vars(worker))

def refused(fn, *args, **kwargs):
    try:
        fn(*args, **kwargs)
    except procguard.ProcessBlocked:
        return "refused"
    except Exception as err:
        return "other:" + type(err).__name__
    return "allowed"
"""


def run_guarded(body: str) -> str:
    code = PRELUDE + textwrap.dedent(body)
    proc = subprocess.run(
        [sys.executable, "-I", "-c", code],
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert proc.returncode == 0, proc.stderr
    return proc.stdout.strip()


def test_subprocess_and_os_system_are_refused():
    out = run_guarded("""
        import os, subprocess
        print(refused(subprocess.run, ["true"]))
        print(refused(os.system, "true"))
        print(refused(os.popen, "true"))
    """)
    assert out.split() == ["refused"] * 3


def test_fork_exec_and_spawn_are_refused():
    out = run_guarded("""
        import os, pty
        print(refused(os.fork))
        print(refused(os.execv, "/bin/true", ["true"]))
        print(refused(os.posix_spawn, "/bin/true", ["true"], {}))
        print(refused(os.spawnv, os.P_WAIT, "/bin/true", ["true"]))
        print(refused(pty.spawn, ["true"]))
    """)
    assert out.split() == ["refused"] * 5


def test_fork_exec_without_an_audit_event_is_refused():
    # multiprocessing's spawn start method calls _posixsubprocess.fork_exec
    # directly, which raises no audit event; so does a reload of it.
    out = run_guarded("""
        import multiprocessing, os, sys
        p = multiprocessing.get_context("spawn").Process(target=os.getpid)
        print(refused(p.start))
        del sys.modules["_posixsubprocess"]
        print(refused(__import__, "_posixsubprocess"))
    """)
    assert out.split() == ["refused"] * 2


def test_platform_probe_degrades_instead_of_failing():
    # pycryptodome calls platform.architecture(), which runs `file`.
    out = run_guarded("""
        import platform
        print(platform.architecture()[0])
    """)
    assert out.endswith("bit")


def test_no_sub_interpreter_can_run_a_program(tmp_path):
    # Audit hooks are per interpreter, so a sub-interpreter would run
    # os.system unguarded. Creating one is refused however the module is
    # imported; the worker's netguard hook (added first) refuses first.
    marker = tmp_path / "ran"
    cmd = f"touch {marker}"
    out = run_guarded(f"""
        import importlib, os
        def attempt(load):
            try:
                mod = load()
                interp = mod.create()
                mod.run_string(interp, "import os; os.system({cmd!r})")
            except OSError:
                return "blocked"
            return "ran"
        def stmt():
            import _xxsubinterpreters
            return _xxsubinterpreters
        print(attempt(stmt))
        print(attempt(lambda: __import__("_xxsubinterpreters")))
        print(attempt(lambda: importlib.import_module("_xxsubinterpreters")))
    """)
    assert out.split() == ["blocked"] * 3
    assert not marker.exists()


PROCGUARD_ONLY = f"""
import sys
sys.path.insert(0, {HERE!r})
import procguard
"""


def run_isolated(code: str) -> str:
    proc = subprocess.run(
        [sys.executable, "-I", "-c", code],
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert proc.returncode == 0, proc.stderr
    return proc.stdout.strip()


def test_procguard_alone_refuses_sub_interpreter_modules():
    # procguard's own hook refuses too, not only netguard's.
    out = run_isolated(PROCGUARD_ONLY + textwrap.dedent("""
        import importlib
        procguard.install()
        for load in [lambda: __import__("_xxsubinterpreters"),
                     lambda: importlib.import_module("_xxinterpchannels"),
                     lambda: __import__("_interpreters"),
                     lambda: __import__("interpreters")]:
            try:
                load()
            except procguard.ProcessBlocked:
                print("refused")
            except Exception as err:
                print("other:" + type(err).__name__)
            else:
                print("allowed")
    """))
    assert out.split() == ["refused"] * 4


def test_procguard_install_refuses_when_a_sub_interpreter_module_is_loaded():
    out = run_isolated(PROCGUARD_ONLY + textwrap.dedent("""
        import _xxsubinterpreters
        try:
            procguard.install()
        except procguard.ProcessBlocked:
            print("refused")
        else:
            print("allowed")
    """))
    assert out == "refused"
