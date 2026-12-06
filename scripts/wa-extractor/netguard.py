"""In-process network lock for the WhatsApp extractor.

The extractor holds the key that opens every chat on a customer's phone,
so nothing it runs may reach the network. Compose puts it on an
internal-only network; this is the second lock, inside the process.
install() does two things:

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
   refuses every name rather than trust an answer it never sees. The
   lookup itself is left to the internal-only network to contain.
2. socket.create_connection, urllib.request.urlopen and
   socket.getaddrinfo are replaced, so the common paths fail early with
   the same error.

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


class NetworkBlocked(OSError):
    pass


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


def install() -> None:
    """Add the audit hook and replace the outbound entry points.
    Idempotent. The audit hook stays even if the rest is undone."""
    if getattr(socket, "_wa_netguard", False):
        return
    sys.addaudithook(_audit)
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
