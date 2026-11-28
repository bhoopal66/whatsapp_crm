// ============================================================
// DNS for webhook deliveries: a time limit, and few at once.
//
// `dns.lookup` is getaddrinfo on one of libuv's four threads, cannot be
// cancelled, and takes the resolver's own timeout (10 s and more) for a
// name that never answers: a few such names stop every other lookup and
// file operation of the process. A `Resolver` asks the name servers on
// its own sockets and is cancelled, so a hung name holds one slot for
// LOOKUP_TIMEOUT_MS and no thread. It does not read /etc/hosts, where
// no public address belongs anyway.
// ============================================================

import type { LookupAddress } from 'node:dns';
import { Resolver } from 'node:dns/promises';

import { FairQueue } from './fair-queue';

/** Longest one lookup may take once it has its slot. */
export const LOOKUP_TIMEOUT_MS = 3000;
/** Lookups at once in the process; one per workspace. */
export const MAX_LOOKUPS = 4;

export type DnsClient = Pick<Resolver, 'resolve4' | 'resolve6' | 'cancel'>;

// One per process, on globalThis: Next.js may bundle this module more
// than once.
function lookups(): FairQueue {
  const g = globalThis as unknown as Record<string, FairQueue | undefined>;
  return (g.__wacrmWebhookLookups ??= new FairQueue({
    total: MAX_LOOKUPS,
    perKey: 1,
    maxWaiting: 100,
    // Never reached: deliveries, 2 at once a workspace a queue, ask.
    maxWaitingPerKey: 100,
  }));
}

async function resolveHost(
  host: string,
  client: DnsClient
): Promise<LookupAddress[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      // Both families end; one that answered already is kept below.
      client.cancel();
      setTimeout(() => reject(new Error(`DNS timeout for ${host}`)), 50);
    }, LOOKUP_TIMEOUT_MS);
  });
  try {
    const [v4, v6] = await Promise.race([
      Promise.allSettled([client.resolve4(host), client.resolve6(host)]),
      late,
    ]);
    const answers: LookupAddress[] = [];
    if (v4.status === 'fulfilled')
      for (const address of v4.value) answers.push({ address, family: 4 });
    if (v6.status === 'fulfilled')
      for (const address of v6.value) answers.push({ address, family: 6 });
    if (answers.length === 0 && v4.status === 'rejected') throw v4.reason;
    return answers;
  } finally {
    clearTimeout(timer);
  }
}

/** Every address of `host`, in `accountId`'s turn. Rejects on a timeout. */
export function boundedLookup(
  accountId: string,
  host: string,
  makeClient: () => DnsClient = () => new Resolver({ timeout: 1000, tries: 2 })
): Promise<LookupAddress[]> {
  return lookups().run(accountId, host, () => resolveHost(host, makeClient()));
}
