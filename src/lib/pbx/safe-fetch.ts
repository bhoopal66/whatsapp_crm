/**
 * The one way the server talks to a PBX. A workspace's admin chooses the
 * PBX address, and the PBX chooses what it answers, so neither may steer
 * the server at something internal, keep a request open, or fill the
 * memory of a process every workspace shares:
 *
 * - the address the socket connects to is judged, not only the name
 *   (`base-url-guard.ts` judges the name when it is saved): private,
 *   loopback, link-local and metadata addresses are refused;
 * - a host the operator listed in PBX_ALLOWED_HOSTS may be on the LAN,
 *   never link-local or a metadata address, and loopback only when it is
 *   listed as such (`localhost`, or the address itself);
 * - no redirect is followed: Yeastar hands out its files on its own
 *   origin (`resourceUrl`), and the voicemail player has refused
 *   redirects in production since it exists;
 * - one deadline covers the headers and the whole body.
 *
 * The size of a body is the caller's: `readCapped` / `streamCapped`.
 */
import { BlockList, isIP } from 'node:net';

import { isPrivateOrReservedIp, type Resolver } from '@/lib/webhooks/ssrf';
import { guardedRequest, UnsafeUrlError } from '@/lib/webhooks/safe-fetch';

import { pbxAllowedHosts } from './base-url-guard';

/** An API answer: a full CDR page is well under this. */
export const PBX_API_MAX_BYTES = 8 * 1024 * 1024;
/** A recording or voicemail: the call-recordings bucket's own limit. */
export const PBX_AUDIO_MAX_BYTES = 200 * 1024 * 1024;

const DEFAULT_TOTAL_MS = 30_000;

/** Yeastar requires a User-Agent; `node:http` sends none by itself. */
const DEFAULT_USER_AGENT = 'wacrm';

const LAN = new BlockList();
LAN.addSubnet('10.0.0.0', 8, 'ipv4');
LAN.addSubnet('172.16.0.0', 12, 'ipv4');
LAN.addSubnet('192.168.0.0', 16, 'ipv4');
LAN.addSubnet('100.64.0.0', 10, 'ipv4');
LAN.addSubnet('fc00::', 7, 'ipv6');

/** Cloud metadata services that sit inside the LAN ranges. */
const METADATA = new Set(['100.100.100.200', 'fd00:ec2::254']);

function isLan(raw: string): boolean {
  const ip = raw.toLowerCase();
  const family = isIP(ip);
  if (family === 0 || METADATA.has(ip)) return false;
  return LAN.check(ip, family === 4 ? 'ipv4' : 'ipv6');
}

/** True when the operator listed this URL's host (`host` or `host:port`). */
export function isListedPbxHost(
  url: URL,
  allowed: Set<string> = pbxAllowedHosts()
): boolean {
  return (
    allowed.has(url.host.toLowerCase()) ||
    allowed.has(url.hostname.toLowerCase())
  );
}

/** Which addresses a socket for `url` must not connect to. */
export function blockedPbxAddress(
  url: URL,
  listed: boolean
): (ip: string) => boolean {
  if (!listed) return isPrivateOrReservedIp;
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (isIP(host)) return (ip) => ip.toLowerCase() !== host;
  const loopback = host === 'localhost';
  return (ip) =>
    isPrivateOrReservedIp(ip) &&
    !isLan(ip) &&
    !(loopback && (ip === '127.0.0.1' || ip === '::1'));
}

export interface PbxFetchOptions {
  /** Headers and body together. Default 30 s. */
  totalMs?: number;
  /** For tests. */
  allowedHosts?: Set<string>;
  resolve?: Resolver;
}

export async function pbxFetch(
  rawUrl: string,
  init: RequestInit = {},
  opts: PbxFetchOptions = {}
): Promise<Response> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new UnsafeUrlError('Malformed URL');
  }
  const headers = new Headers(init.headers);
  if (!headers.has('user-agent')) headers.set('user-agent', DEFAULT_USER_AGENT);
  const deadline = AbortSignal.timeout(opts.totalMs ?? DEFAULT_TOTAL_MS);
  const res = await guardedRequest(
    url.href,
    {
      ...init,
      headers,
      signal: init.signal ? AbortSignal.any([init.signal, deadline]) : deadline,
    },
    {
      isBlocked: blockedPbxAddress(
        url,
        isListedPbxHost(url, opts.allowedHosts)
      ),
      resolve: opts.resolve,
      maxDecodedBytes: PBX_AUDIO_MAX_BYTES,
    }
  );
  if (res.status >= 300 && res.status < 400 && res.status !== 304) {
    await res.body?.cancel().catch(() => {});
    throw new UnsafeUrlError(`Refusing a redirect (HTTP ${res.status})`);
  }
  return res;
}
