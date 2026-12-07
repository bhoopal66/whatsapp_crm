"""In-process program lock for the extractor's worker.

worker.py holds the backup's key and runs third-party code (upstream
WhatsApp-Chat-Exporter and pycryptodome), so it must never start another
program: a child would outlive our audit hooks' view and could do
anything the container allows. install() is called by worker.py's main,
before upstream is imported. It is never installed in server.py, which
must start the worker.

1. An audit hook (sys.addaudithook; it cannot be removed once added)
   refuses, with ProcessBlocked, the audit events behind every Python
   way of starting or cloning a process: subprocess.Popen (also
   os.popen, platform's `file` probe), os.system, os.exec (every
   os.exec*), os.posix_spawn (and posix_spawnp), os.spawn, os.fork,
   os.forkpty, pty.spawn and os.startfile.
2. _posixsubprocess.fork_exec raises no audit event, and multiprocessing
   (its spawn and forkserver start methods, its resource tracker) calls
   it directly, so it is replaced on the module and in subprocess; and
   reloading _posixsubprocess to get the real one back is refused.

ProcessBlocked is an OSError, like a missing program: stdlib code that
tolerates a failed start (platform.architecture(), which pycryptodome
calls once) carries on without it.

What this cannot stop: native code. A C extension, or ctypes calling
into a loaded library (ctypes.pythonapi resolves any libc symbol,
system and execve included), forks and execs below Python, where no
audit event is raised. ctypes is left alone: pycryptodome loads its
own .so files and reads ctypes.pythonapi through it, and once that is
allowed a dlopen allow-list would not keep libc out. Python written to
dodge the hook (building a fresh _posixsubprocess module from its spec)
can too. The container is the lock there: read-only filesystem, no
capabilities, no-new-privileges, an internal-only network.
"""

from __future__ import annotations

import sys

# Every audit event that starts, replaces or clones a process.
_PROCESS_EVENTS = frozenset({
    "subprocess.Popen",
    "os.system",
    "os.exec",
    "os.posix_spawn",
    "os.spawn",
    "os.fork",
    "os.forkpty",
    "pty.spawn",
    "os.startfile",
})


class ProcessBlocked(OSError):
    pass


def _refuse(*_a, **_k):
    raise ProcessBlocked("starting a program is disabled in wa-extractor")


def _audit(event: str, args: tuple) -> None:
    # Runs on every audit event in the process: return fast.
    if event in _PROCESS_EVENTS:
        _refuse()
    if event == "import" and args and args[0] == "_posixsubprocess":
        # A reload would hand back the real fork_exec (step 2 above).
        _refuse()


def install() -> None:
    """Add the audit hook and replace fork_exec. Idempotent."""
    if getattr(sys, "_wa_procguard", False):
        return
    import _posixsubprocess
    import subprocess

    _posixsubprocess.fork_exec = _refuse
    subprocess._fork_exec = _refuse  # type: ignore[attr-defined]
    sys.addaudithook(_audit)
    sys._wa_procguard = True  # type: ignore[attr-defined]
