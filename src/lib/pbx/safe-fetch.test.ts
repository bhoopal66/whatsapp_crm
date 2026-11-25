import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { BodyTooLargeError, readCapped } from '@/lib/media/capped-body';
import { isPrivateOrReservedIp } from '@/lib/webhooks/ssrf';

import { isInternalAddress } from '../../../scripts/pbx-gateway-guard.mjs';
import { blockedPbxAddress, pbxFetch } from './safe-fetch';
import { callYeastar, resolveConnection } from './yeastar/http';

const servers: http.Server[] = [];
async function serve(handler: http.RequestListener): Promise<string> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return `127.0.0.1:${(server.address() as AddressInfo).port}`;
}
afterEach(() => {
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    s.close();
  }
});

const at = (address: string) => async () => [
  { address, family: address.includes(':') ? 6 : 4 },
];
const api = (
  host: string,
  opts: { timeoutMs?: number; allowedHosts?: Set<string> } = {}
) =>
  callYeastar(
    resolveConnection({
      baseUrl: `http://${host}`,
      timeoutMs: opts.timeoutMs,
    }),
    ((u: string, i: RequestInit) =>
      pbxFetch(u, i, {
        allowedHosts: opts.allowedHosts ?? new Set([host]),
      })) as typeof fetch,
    'GET',
    'x'
  );

describe('pbxFetch', () => {
  it.each(['127.0.0.1', '169.254.169.254', '10.0.0.5', '::1', 'fd00:ec2::254'])(
    'refuses a name that resolves to %s at connect time',
    async (ip) => {
      await expect(
        pbxFetch(
          'https://pbx.example/',
          {},
          { resolve: at(ip), allowedHosts: new Set() }
        )
      ).rejects.toThrow(/non-public/);
    }
  );

  it('refuses a literal internal address', async () => {
    for (const url of ['http://127.0.0.1/', 'http://169.254.169.254/latest/'])
      await expect(
        pbxFetch(url, {}, { allowedHosts: new Set() })
      ).rejects.toThrow(/non-public/);
  });

  it('a listed host may be on the LAN, never a metadata or loopback address', () => {
    const blocked = blockedPbxAddress(new URL('https://pbx.lan'), true);
    expect(blocked('192.168.1.5')).toBe(false);
    for (const ip of [
      '169.254.169.254',
      '127.0.0.1',
      '::1',
      'fe80::1',
      '100.100.100.200',
      'fd00:ec2::254',
      '::ffff:169.254.169.254',
    ])
      expect(blocked(ip)).toBe(true);
    expect(
      blockedPbxAddress(new URL('http://localhost'), true)('127.0.0.1')
    ).toBe(false);
  });

  it.each([301, 302, 307, 308])(
    'never follows a %s to another address',
    async (status) => {
      const reached = vi.fn();
      const target = await serve((_q, s) => {
        reached();
        s.end('secret');
      });
      const pbx = await serve((_q, s) => {
        s.writeHead(status, { location: `http://${target}/` });
        s.end();
      });
      await expect(
        pbxFetch(`http://${pbx}/`, {}, { allowedHosts: new Set([pbx, target]) })
      ).rejects.toThrow(/redirect/);
      await expect(api(pbx)).rejects.toMatchObject({
        errmsg: 'NETWORK ERROR',
      });
      expect(reached).not.toHaveBeenCalled();
    }
  );

  it('sends the User-Agent the PBX requires', async () => {
    let ua: string | undefined;
    const pbx = await serve((q, s) => {
      ua = q.headers['user-agent'];
      s.end('ok');
    });
    await pbxFetch(`http://${pbx}/`, {}, { allowedHosts: new Set([pbx]) });
    expect(ua).toBe('wacrm');
  });

  it('gives up on a body that drips', async () => {
    const pbx = await serve((_q, s) => {
      s.writeHead(200);
      const t = setInterval(() => s.write('x'), 20);
      s.on('close', () => clearInterval(t));
    });
    const res = await pbxFetch(
      `http://${pbx}/`,
      {},
      { allowedHosts: new Set([pbx]), totalMs: 150 }
    );
    await expect(readCapped(res, 1e9)).rejects.toThrow();
    await expect(api(pbx, { timeoutMs: 150 })).rejects.toMatchObject({
      errmsg: 'TIMEOUT',
    });
  });

  it('stops an endless body at the cap', async () => {
    let sent = 0;
    const chunk = Buffer.alloc(256 * 1024);
    const pbx = await serve((_q, s) => {
      const push = () => {
        while (sent < 300 * 1024 * 1024) {
          sent += chunk.byteLength;
          if (!s.write(chunk)) return void s.once('drain', push);
        }
        s.end();
      };
      push();
    });
    await expect(api(pbx)).rejects.toMatchObject({
      errmsg: 'RESPONSE TOO LARGE',
    });
    expect(sent).toBeLessThan(60 * 1024 * 1024);
    const res = await pbxFetch(
      `http://${pbx}/`,
      {},
      { allowedHosts: new Set([pbx]) }
    );
    await expect(readCapped(res, 1024)).rejects.toBeInstanceOf(
      BodyTooLargeError
    );
  });
});

describe('the gateway process keeps the same list', () => {
  it.each([
    '127.0.0.1',
    '10.1.2.3',
    '172.16.0.1',
    '192.168.0.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '224.0.0.1',
    '::1',
    '::',
    'fe80::1',
    'fd00::1',
    '::ffff:127.0.0.1',
    '64:ff9b::7f00:1',
    '2002:7f00:1::',
    '8.8.8.8',
    '2606:4700::1111',
  ])('%s', (ip) => {
    expect(isInternalAddress(ip)).toBe(isPrivateOrReservedIp(ip));
  });
});
