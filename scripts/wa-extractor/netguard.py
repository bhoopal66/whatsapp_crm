"""In-process network lock for the WhatsApp extractor.

The extractor holds the key that opens every chat on a customer's phone,
so nothing it runs may reach the network. Compose puts it on an
internal-only network; this is the second lock, inside the process:
after install(), socket.create_connection, urllib.request.urlopen and a
name lookup for any host that is not loopback raise NetworkBlocked.

Upstream (WhatsApp-Chat-Exporter 66e0161) has exactly two network calls,
check_update() and the w3.css download behind --offline; we never reach
either, and this makes sure that stays true if that ever changes.
"""

from __future__ import annotations

import socket
import urllib.request

_LOCAL_HOSTS = {None, "", "localhost", "127.0.0.1", "::1", "0.0.0.0", "::"}


class NetworkBlocked(OSError):
    pass


def _is_local(host: object) -> bool:
    if isinstance(host, bytes):
        host = host.decode("ascii", "replace")
    return host in _LOCAL_HOSTS


def install() -> None:
    """Replace the three outbound entry points. Idempotent."""
    if getattr(socket, "_wa_netguard", False):
        return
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
