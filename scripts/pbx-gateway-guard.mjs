// The event gateway's connect-time guard. The app answers the socket URL
// (`/api/pbx/gateway/session`) and whether the operator listed its host
// in PBX_ALLOWED_HOSTS (`hostListed`); this keeps the socket off internal
// addresses whatever the name resolves to when it connects. The global
// WebSocket takes no resolver, but `net` reads `dns.lookup` at every
// connect, so the process-wide lookup is wrapped. An unlisted host uses
// the app's ranges (src/lib/webhooks/ssrf.ts; compared in
// src/lib/pbx/safe-fetch.test.ts). A listed one may be on the LAN.

import dns from 'node:dns';
import { BlockList, isIP } from 'node:net';

const internal = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 3],
])
  internal.addSubnet(net, prefix, 'ipv4');
for (const [net, prefix] of [
  ['::', 96],
  // NAT64, Teredo and 6to4 wrap an IPv4 address: a PBX needs none of them.
  ['64:ff9b::', 32],
  ['2001::', 32],
  ['2002::', 16],
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
])
  internal.addSubnet(net, prefix, 'ipv6');

export function isInternalAddress(ip) {
  const family = isIP(ip);
  if (family === 0) return true;
  return internal.check(ip, family === 4 ? 'ipv4' : 'ipv6');
}

// Refused for a listed host too: link-local and metadata services.
const NEVER = new BlockList();
NEVER.addSubnet('169.254.0.0', 16, 'ipv4');
NEVER.addAddress('100.100.100.200', 'ipv4');
NEVER.addSubnet('fe80::', 10, 'ipv6');
NEVER.addAddress('fd00:ec2::254', 'ipv6');
const isNever = (ip) => NEVER.check(ip, isIP(ip) === 6 ? 'ipv6' : 'ipv4');

const guarded = new Map();

/** Throws for a refused literal; a name is judged at each connect. */
export function guardSocketHost(rawUrl, hostListed) {
  const host = new URL(rawUrl).hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const refuses = hostListed === true ? isNever : isInternalAddress;
  if (isIP(host)) {
    if (refuses(host)) throw new Error('refusing an internal PBX address');
    return;
  }
  guarded.set(host, refuses);
}

/** Wraps dns.lookup; names never passed to guardSocketHost are untouched. */
export function installLookupGuard() {
  const plain = dns.lookup;
  dns.lookup = function lookup(hostname, options, callback) {
    if (typeof options === 'function') return plain(hostname, options);
    const refuses = guarded.get(String(hostname).toLowerCase());
    if (!refuses) return plain(hostname, options, callback);
    return plain(hostname, options, (err, address, family) => {
      if (err) return callback(err, address, family);
      const all = Array.isArray(address)
        ? address.map((a) => a.address)
        : [address];
      if (all.some(refuses))
        return callback(new Error('refusing an internal PBX address'), '', 0);
      return callback(null, address, family);
    });
  };
  return () => {
    dns.lookup = plain;
  };
}
