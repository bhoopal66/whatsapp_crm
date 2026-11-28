import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: (s: string) => s }));
const dns = vi.hoisted(() => ({ asked: [] as string[], open: 0, most: 0 }));
vi.mock('node:dns/promises', () => {
  const lookup = async (host: string) => ask(host, 4);
  /** A name under hung.test never answers; others are public. */
  async function ask(host: string, family: number) {
    dns.asked.push(host);
    if (host.endsWith('.hung.test')) {
      dns.most = Math.max(dns.most, ++dns.open);
      return new Promise<never>(() => {});
    }
    return [{ address: '93.184.215.14', family }];
  }
  class Resolver {
    private ends: (() => void)[] = [];
    resolve4 = async (host: string) => {
      const asked = ask(host, 4);
      const cancelled = new Promise<never>((_, reject) =>
        this.ends.push(() => {
          dns.open--;
          reject(new Error('ECANCELLED'));
        })
      );
      return (await Promise.race([asked, cancelled])).map((a) => a.address);
    };
    resolve6 = async () => {
      throw new Error('ENODATA');
    };
    cancel = () => this.ends.splice(0).forEach((f) => f());
  }
  return { lookup, Resolver, default: { lookup, Resolver } };
});
const posted = vi.hoisted(() => [] as string[]);
vi.mock('./safe-fetch', () => ({
  UnsafeUrlError: class extends Error {},
  guardedRequest: async (
    url: string,
    _init: unknown,
    opts: { resolve: (h: string) => Promise<{ address: string }[]> }
  ) => {
    const host = new URL(url).hostname;
    if ((await opts.resolve(host))[0].address) posted.push(host);
    return new Response('ok');
  },
}));

import { LOOKUP_TIMEOUT_MS } from './bounded-lookup';
import { deliverSigned } from './deliver';

function db(hosts: string[], failures: string[]) {
  const b: Record<string, unknown> = {};
  b.select = b.eq = b.update = () => b;
  b.contains = async () => ({
    data: hosts.map((h) => ({ id: h, url: `https://${h}/`, secret: 's' })),
    error: null,
  });
  // A delivery that waited reads its endpoint again; an unreadable one
  // is dropped.
  b.maybeSingle = async () => ({ data: { is_active: true }, error: null });
  return {
    from: () => b,
    rpc: async (_fn: string, a: { endpoint_id: string }) => {
      failures.push(a.endpoint_id);
      return { data: null, error: null };
    },
  } as unknown as SupabaseClient;
}

beforeEach(() => {
  vi.useFakeTimers();
  Object.assign(dns, { asked: [], open: 0, most: 0 });
  posted.length = 0;
});
afterEach(() => {
  vi.useRealTimers();
});

describe('DNS of a delivery', () => {
  it('a hung name fails its own delivery in time and holds no other workspace', async () => {
    const failures: string[] = [];
    const hung = deliverSigned(
      db(
        Array.from({ length: 20 }, (_, i) => `n${i}.hung.test`),
        failures
      ),
      'acct-hung',
      'contact.opted_out',
      {}
    );
    await vi.advanceTimersByTimeAsync(0);
    const other = deliverSigned(
      db(['good.test'], failures),
      'acct-good',
      'contact.opted_out',
      {}
    );
    await vi.advanceTimersByTimeAsync(0);
    await other;
    expect(posted).toEqual(['good.test']);
    expect(dns.most).toBe(1);
    // One lookup a delivery: the check's answer is the connect's.
    expect(dns.asked.filter((h) => h === 'good.test')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(LOOKUP_TIMEOUT_MS + 100);
    expect(failures).toContain('n0.hung.test');
    await vi.advanceTimersByTimeAsync(20 * (LOOKUP_TIMEOUT_MS + 100));
    await hung;
    expect(failures).toHaveLength(20);
    expect(dns.most).toBe(1);
  });

  it('four workspaces of hung names hold every slot for one lookup only', async () => {
    const failures: string[] = [];
    for (let a = 0; a < 5; a++)
      void deliverSigned(
        db(
          Array.from({ length: 20 }, (_, i) => `a${a}n${i}.hung.test`),
          failures
        ),
        `acct-${a}`,
        'contact.opted_out',
        {}
      );
    await vi.advanceTimersByTimeAsync(0);
    expect(dns.most).toBe(4);
    const other = deliverSigned(
      db(['good.test'], failures),
      'acct-b',
      'contact.opted_out',
      {}
    );
    await vi.advanceTimersByTimeAsync(3 * (LOOKUP_TIMEOUT_MS + 100));
    await other;
    expect(posted).toEqual(['good.test']);
    await vi.advanceTimersByTimeAsync(400_000);
    expect(failures).toHaveLength(100);
    expect(dns.most).toBe(4);
  });
});
