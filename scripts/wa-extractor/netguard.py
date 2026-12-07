"""In-process network lock for the WhatsApp extractor.

The extractor holds the key that opens every chat on a customer's phone,
so nothing it runs may reach the network. Compose puts it on an
internal-only network; this is the second lock, inside the process.
install() does four things:

1. An audit hook (sys.addaudithook; it cannot be removed once added)
   refuses, with NetworkBlocked, every socket.connect / connect_ex,
   sendto and sendmsg to an address that is not loopback (127.0.0.0/8,
   ::1) or an AF_UNIX path, and every name lookup (getaddrinfo,
   gethostbyname, gethostbyaddr, getnameinfo) of a host that is not
   loopback. That catches a raw socket.socket().connect(...), which the
   wrappers below never see. bind / listen / accept are not refused, so
   the server's own listening socket keeps working. Only an IP literal
   passes: CPython resolves a host name given to connect/sendto before
   it raises the audit event (that lookup is not audited), so the hook
   refuses every name rather than trust an answer it never sees.
2. socket.socket's connect, connect_ex, sendto and sendmsg are wrapped
   with the same rule, checked before CPython sees the address, so a
   name is refused before it is ever resolved: no DNS query leaves.
   ssl and asyncio sockets go through these (asyncio resolves through
   socket.getaddrinfo first, refused below).
3. socket.create_connection, urllib.request.urlopen and
   socket.getaddrinfo are replaced, so the common paths fail early with
   the same error.

4. Sub-interpreters: audit hooks are per interpreter, so code run in a
   sub-interpreter (os.system, a lookup) would not meet this hook at
   all. The hook refuses importing the modules that create one
   (3.12's _xxsubinterpreters, _xxinterpchannels, _xxinterpqueues, their
   later names _interpreters, _interpchannels, _interpqueues, and
   interpreters: any name starting _xxsubinterp, _xxinterp or _interp,
   or equal to interpreters). The import event is raised for the import
   statement, __import__, importlib.import_module and loading from a
   spec alike. install() raises if one is already imported, since the
   hook never sees a module that is already loaded. The C-level
   cpython.PyInterpreterState_New event is deliberately not refused:
   raising there crashed 3.12.

What this cannot stop: a send or connect on a _socket.socket (the C
type, which socket.socket wraps) still resolves a name before the audit
hook refuses it, so one DNS query could leave that way, and native code
(a C extension, ctypes) talks to the kernel below every audit event.
The internal-only network is the lock there.

Upstream (WhatsApp-Chat-Exporter 66e0161) has exactly two network calls,
check_update() and the w3.css download behind --offline; we never reach
either, and this makes sure that stays true if that ever changes.
"""

from __future__ import annotations

import ipaddress
import socket
import sys
import urllib.request

# Hosts a lookup may name: loopback, and the wildcard / empty host a
# listening socket resolves before bind. A lookup of these does no I/O.
_LOCAL_HOSTS = {None, "", "localhost", "127.0.0.1", "::1", "0.0.0.0", "::"}

# Audit events that carry (socket, address) and send to that address.
# connect_ex raises socket.connect too.
_SEND_EVENTS = {"socket.connect", "socket.sendto", "socket.sendmsg"}
# Audit events whose first argument is a host to look up (for
# getnameinfo, a sockaddr whose first item is the host).
_LOOKUP_EVENTS = {
    "socket.getaddrinfo",
    "socket.gethostbyname",
    "socket.gethostbyaddr",
    "socket.getnameinfo",
}


# Modules that create a sub-interpreter, which our audit hook would not
# follow into (step 4 above).
_INTERP_PREFIXES = ("_xxsubinterp", "_xxinterp", "_interp")


class NetworkBlocked(OSError):
    pass


def _is_interp_module(name: object) -> bool:
    return isinstance(name, str) and (
        name == "interpreters" or name.startswith(_INTERP_PREFIXES)
    )


def _is_local(host: object) -> bool:
    if isinstance(host, bytes):
        host = host.decode("ascii", "replace")
    return host in _LOCAL_HOSTS


def _is_loopback_ip(host: object) -> bool:
    """True only for an IP literal in 127.0.0.0/8 or ::1 (also written
    ::ffff:127.x). A name, the wildcard or anything unparsable is not."""
    if isinstance(host, bytes):
        host = host.decode("ascii", "replace")
    if not isinstance(host, str):
        return False
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        return False
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        ip = ip.ipv4_mapped
    return ip.is_loopback


def _send_allowed(sock: object, address: object) -> bool:
    family = getattr(sock, "family", None)
    if family == socket.AF_UNIX:
        return True
    if address is None:
        # sendmsg without an address goes to the connected peer, which
        # already passed socket.connect.
        return True
    if family in (socket.AF_INET, socket.AF_INET6):
        return (
            isinstance(address, tuple)
            and len(address) > 0
            and _is_loopback_ip(address[0])
        )
    # Any other family (netlink, packet, vsock, ...) is refused.
    return False


def _audit(event: str, args: tuple) -> None:
    # Runs on every audit event in the process: return fast.
    if event == "import":
        if args and _is_interp_module(args[0]):
            raise NetworkBlocked(
                "sub-interpreters are disabled in wa-extractor"
            )
        return
    if not event.startswith("socket."):
        return
    if event in _SEND_EVENTS:
        try:
            ok = _send_allowed(args[0], args[1])
        except Exception:  # noqa: BLE001 - an unexpected shape fails closed
            ok = False
    elif event in _LOOKUP_EVENTS:
        try:
            host = args[0]
            if event == "socket.getnameinfo":
                host = host[0]
            ok = _is_local(host) or _is_loopback_ip(host)
        except Exception:  # noqa: BLE001 - an unexpected shape fails closed
            ok = False
    else:
        return
    if not ok:
        raise NetworkBlocked("network disabled in wa-extractor")


def _check_send(sock: object, address: object) -> None:
    try:
        ok = _send_allowed(sock, address)
    except Exception:  # noqa: BLE001 - an unexpected shape fails closed
        ok = False
    if not ok:
        raise NetworkBlocked("network disabled in wa-extractor")


def _wrap_socket_class() -> None:
    """Check the address before socket.socket hands it to CPython, which
    resolves a name before raising the audit event."""
    cls = socket.socket
    real_connect, real_connect_ex = cls.connect, cls.connect_ex
    real_sendto, real_sendmsg = cls.sendto, cls.sendmsg

    def connect(self, address):
        _check_send(self, address)
        return real_connect(self, address)

    def connect_ex(self, address):
        _check_send(self, address)
        return real_connect_ex(self, address)

    def sendto(self, data, *args):
        # sendto(data, address) or sendto(data, flags, address); any
        # other shape fails closed here.
        _check_send(self, args[-1] if args else "")
        return real_sendto(self, data, *args)

    def sendmsg(self, buffers, *args, **kwargs):
        # The address is the fourth argument; without one the message
        # goes to the connected peer, which passed connect.
        address = kwargs.get("address", args[2] if len(args) > 2 else None)
        _check_send(self, address)
        return real_sendmsg(self, buffers, *args, **kwargs)

    cls.connect, cls.connect_ex = connect, connect_ex
    cls.sendto, cls.sendmsg = sendto, sendmsg


def install() -> None:
    """Add the audit hook and replace the outbound entry points.
    Idempotent. The audit hook stays even if the rest is undone."""
    if getattr(socket, "_wa_netguard", False):
        return
    loaded = sorted(m for m in sys.modules if _is_interp_module(m))
    if loaded:
        # The hook only sees an import, never a module already loaded.
        raise NetworkBlocked(
            f"sub-interpreter module already imported: {loaded}"
        )
    sys.addaudithook(_audit)
    _wrap_socket_class()
    real_getaddrinfo = socket.getaddrinfo

    def create_connection(*_a, **_k):
        raise NetworkBlocked("network disabled in wa-extractor")

    def urlopen(*_a, **_k):
        raise NetworkBlocked("network disabled in wa-extractor")

    def getaddrinfo(host, *args, **kwargs):
        if not _is_local(host):
            raise NetworkBlocked("network disabled in wa-extractor")
        return real_getaddrinfo(host, *args, **kwargs)

    socket.create_connection = create_connection
    urllib.request.urlopen = urlopen
    socket.getaddrinfo = getaddrinfo
    socket._wa_netguard = True  # type: ignore[attr-defined]
