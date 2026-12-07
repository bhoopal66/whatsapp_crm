"""Tests for netguard's audit hook. The hook cannot be removed once
added, so each case runs in its own isolated interpreter (python -I)
and reports what happened on stdout; this test process stays unguarded.
"""

from __future__ import annotations

import os
import subprocess
import sys
import textwrap

HERE = os.path.dirname(os.path.abspath(__file__))

PRELUDE = f"""
import sys
sys.path.insert(0, {HERE!r})
import socket
import netguard
netguard.install()

def refused(fn, *args):
    try:
        fn(*args)
    except netguard.NetworkBlocked:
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


def test_raw_connect_to_public_ip_is_refused():
    out = run_guarded("""
        s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        s.settimeout(2)
        print(refused(s.connect, ("1.2.3.4", 443)))
    """)
    assert out == "refused"


def test_raw_connect_ex_to_public_ip_is_refused():
    out = run_guarded("""
        s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        s.settimeout(2)
        print(refused(s.connect_ex, ("1.2.3.4", 443)))
    """)
    assert out == "refused"


def test_named_and_wildcard_connects_are_refused():
    # Only a loopback IP literal passes: a name is refused even when it
    # resolves to loopback (CPython resolves a name before the audit
    # event, so the hook sees the name, never the answer).
    out = run_guarded("""
        srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        srv.bind(("127.0.0.1", 0))
        srv.listen()
        port = srv.getsockname()[1]
        for addr in [("localhost", port), ("0.0.0.0", port)]:
            s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            s.settimeout(2)
            print(refused(s.connect, addr))
    """)
    assert out.split() == ["refused"] * 2


class _Sock:
    def __init__(self, family):
        self.family = family


def test_hook_decision_for_ipv6_and_other_families():
    # The decision itself, called directly (no hook installed here), so
    # it runs where the host has no IPv6.
    import socket

    import netguard

    def verdict(family, address):
        try:
            netguard._audit("socket.connect", (_Sock(family), address))
        except netguard.NetworkBlocked:
            return "refused"
        return "allowed"

    assert verdict(socket.AF_INET6, ("2001:db8::1", 443, 0, 0)) == "refused"
    assert verdict(socket.AF_INET6, ("::ffff:1.2.3.4", 443, 0, 0)) == "refused"
    assert verdict(socket.AF_INET6, ("::", 443, 0, 0)) == "refused"
    assert verdict(socket.AF_INET6, ("::1", 443, 0, 0)) == "allowed"
    assert verdict(socket.AF_INET6, ("::ffff:127.0.0.1", 443, 0, 0)) == "allowed"
    assert verdict(socket.AF_INET, ("127.8.9.10", 443)) == "allowed"
    assert verdict(socket.AF_UNIX, "/tmp/x.sock") == "allowed"
    assert verdict(socket.AF_NETLINK, (0, 0)) == "refused"
    assert verdict(socket.AF_INET, "garbage") == "refused"


def test_udp_sendto_and_sendmsg_to_public_ip_are_refused():
    out = run_guarded("""
        u = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        print(refused(u.sendto, b"x", ("8.8.8.8", 53)))
        print(refused(u.sendmsg, [b"x"], [], 0, ("8.8.8.8", 53)))
    """)
    assert out.split() == ["refused", "refused"]


def test_lookups_of_public_names_are_refused_below_the_wrappers():
    # _socket is the C module: the getaddrinfo wrapper never sees this.
    out = run_guarded("""
        import _socket
        print(refused(_socket.getaddrinfo, "example.com", 443))
        print(refused(socket.gethostbyname, "example.com"))
        print(refused(socket.gethostbyaddr, "8.8.8.8"))
        print(refused(socket.getnameinfo, ("8.8.8.8", 53), 0))
    """)
    assert out.split() == ["refused"] * 4


def test_asyncio_connect_to_public_ip_is_refused():
    # asyncio skips socket.create_connection and getaddrinfo for an IP
    # literal, so only the audit hook stands in the way.
    out = run_guarded("""
        import asyncio
        async def main():
            try:
                await asyncio.wait_for(
                    asyncio.open_connection("1.2.3.4", 443), 2)
            except netguard.NetworkBlocked:
                return "refused"
            except Exception as err:
                return "other:" + type(err).__name__
            return "allowed"
        print(asyncio.run(main()))
    """)
    assert out == "refused"


def test_loopback_listen_accept_and_connect_still_work():
    out = run_guarded("""
        srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        srv.bind(("127.0.0.1", 0))
        srv.listen()
        c = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        c.settimeout(5)
        c.connect(srv.getsockname())
        conn, _ = srv.accept()
        c.sendall(b"ping")
        print(conn.recv(4).decode())
        print(socket.getaddrinfo("localhost", 80)[0][0].name)
        u = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        u.bind(("127.0.0.1", 0))
        u.sendto(b"pong", u.getsockname())
        print(u.recv(4).decode())
    """)
    # `localhost` is ::1 first where /etc/hosts lists it so (a plain
    # container): either loopback family shows name lookups still work.
    ping, family, pong = out.split()
    assert (ping, pong) == ("ping", "pong")
    assert family in ("AF_INET", "AF_INET6")


def test_asyncio_server_on_wildcard_like_uvicorn_still_works():
    out = run_guarded("""
        import asyncio
        async def main():
            async def echo(r, w):
                w.write(await r.read(4))
                await w.drain()
                w.close()
            srv = await asyncio.start_server(echo, "0.0.0.0", 0)
            port = srv.sockets[0].getsockname()[1]
            r, w = await asyncio.open_connection("127.0.0.1", port)
            w.write(b"ping")
            await w.drain()
            data = await r.read(4)
            w.close()
            srv.close()
            return data.decode()
        print(asyncio.run(main()))
    """)
    assert out == "ping"


def test_unix_sockets_still_work():
    out = run_guarded("""
        import os, tempfile
        a, b = socket.socketpair()
        a.sendall(b"pair")
        print(b.recv(4).decode())
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "s")
            srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            srv.bind(path)
            srv.listen()
            c = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            c.connect(path)
            conn, _ = srv.accept()
            c.sendall(b"unix")
            print(conn.recv(4).decode())
    """)
    assert out.split() == ["pair", "unix"]


def test_named_connect_is_refused_before_any_lookup():
    # CPython resolves a name inside connect/sendto before it raises the
    # socket.connect / sendto audit event, and that lookup is not audited.
    # A recorder added ahead of netguard's hook sees every socket event:
    # had the C connect run, its event would show here (after the
    # lookup). None may: the wrapper refuses the name first.
    code = f"""
import sys
sys.path.insert(0, {HERE!r})
seen = []
def record(event, args):
    if event.startswith("socket.") and event != "socket.__new__":
        seen.append(event)
sys.addaudithook(record)
import asyncio, socket
import netguard
netguard.install()
def refused(fn, *args):
    try:
        fn(*args)
    except netguard.NetworkBlocked:
        return "refused"
    except Exception as err:
        return "other:" + type(err).__name__
    return "allowed"
s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
s.settimeout(2)
print(refused(s.connect, ("example.com", 80)))
print(refused(s.connect_ex, ("example.com", 80)))
u = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
print(refused(u.sendto, b"x", ("example.com", 53)))
print(refused(u.sendto, b"x", 0, ("example.com", 53)))
print(refused(u.sendmsg, [b"x"], [], 0, ("example.com", 53)))
async def main():
    try:
        await asyncio.wait_for(asyncio.open_connection("example.com", 80), 2)
    except netguard.NetworkBlocked:
        return "refused"
    except Exception as err:
        return "other:" + type(err).__name__
    return "allowed"
print(asyncio.run(main()))
print("seen=" + ",".join(seen))
"""
    proc = subprocess.run(
        [sys.executable, "-I", "-c", code],
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert proc.returncode == 0, proc.stderr
    *verdicts, seen = proc.stdout.split()
    assert verdicts == ["refused"] * 6
    assert seen == "seen="  # no connect, sendto, sendmsg or getaddrinfo ran


def test_sub_interpreter_modules_cannot_be_imported():
    # Audit hooks are per interpreter: code run in a sub-interpreter
    # never meets this hook, so the modules that create one are refused
    # however they are imported.
    out = run_guarded("""
        import importlib, importlib.util
        for name in ["_xxsubinterpreters", "_xxinterpchannels",
                     "_xxinterpqueues", "_interpreters", "_interpchannels",
                     "_interpqueues", "interpreters"]:
            print(refused(__import__, name))
        print(refused(importlib.import_module, "_xxsubinterpreters"))
        print(refused(exec, "import _xxsubinterpreters"))
        spec = importlib.util.find_spec("_xxsubinterpreters")
        print(refused(importlib.util.module_from_spec, spec))
        print(any(m.startswith("_xx") for m in sys.modules))
    """)
    assert out.split() == ["refused"] * 10 + ["False"]


def test_install_refuses_when_a_sub_interpreter_module_is_loaded():
    # The hook never sees a module that is already imported, so install
    # fails loudly rather than guard a process it cannot cover.
    code = f"""
import sys
sys.path.insert(0, {HERE!r})
import _xxsubinterpreters
import netguard
try:
    netguard.install()
except netguard.NetworkBlocked:
    print("refused")
else:
    print("allowed")
"""
    proc = subprocess.run(
        [sys.executable, "-I", "-c", code],
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert proc.returncode == 0, proc.stderr
    assert proc.stdout.strip() == "refused"
