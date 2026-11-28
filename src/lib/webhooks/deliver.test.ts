import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { after } from 'next/server';

vi.mock('next/server', () => ({ after: vi.fn() }));
vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: (s: string) => s,
  encrypt: (s: string) => s,
}));

// Control the SSRF guard per-test. Delivery goes through the guard's
// address-pinned `safeFetch`, not the global fetch.
vi.mock('@/lib/webhooks/ssrf', () => ({
  isDeliverableUrl: vi.fn(async () => true),
  safeFetch: vi.fn(),
}));

import {
  AFTER_WAIT_MS,
  deliverSigned,
  DISPATCH_WAIT_MS,
  dispatchWebhookEvent,
  MAX_DELIVERIES_PER_ACCOUNT,
  MAX_CONSECUTIVE_FAILURES,
  MAX_WAITING_PER_ACCOUNT,
  MAX_WAITING_PER_ENDPOINT,
  RECHECK_AFTER_MS,
} from './deliver';
import { isDeliverableUrl, safeFetch } from './ssrf';

interface Row {
  id: string;
  url: string;
  secret: string;
  api_key?: { expires_at: string | null; revoked_at: string | null } | null;
}
interface Calls {
  updates: { id: string; payload: Record<string, unknown> }[];
  rpcs: { name: string; args: Record<string, unknown> }[];
}

/** `active` answers the read of an endpoint that waited. */
function makeDb(rows: Row[], calls: Calls, active?: () => unknown) {
  const from = () => {
    let mode: 'select' | 'update' = 'select';
    let payload: Record<string, unknown> = {};
    let id: string | null = null;
    const b: Record<string, unknown> = {
      select: () => b,
      eq: (col: string, val: string) => {
        if (col === 'id') id = val;
        return b;
      },
      update: (p: Record<string, unknown>) => {
        mode = 'update';
        payload = p;
        return b;
      },
      contains: () => Promise.resolve({ data: rows, error: null }),
      maybeSingle: async () => active!(),
      then: (resolve: (v: unknown) => unknown) => {
        if (mode === 'update' && id) calls.updates.push({ id, payload });
        return resolve({ data: null, error: null });
      },
    };
    return b;
  };
  const rpc = (name: string, args: Record<string, unknown>) => {
    calls.rpcs.push({ name, args });
    return Promise.resolve({ data: null, error: null });
  };
  return { from, rpc } as unknown as SupabaseClient;
}

const emptyCalls = (): Calls => ({ updates: [], rpcs: [] });

beforeEach(() => {
  vi.mocked(isDeliverableUrl).mockResolvedValue(true);
  vi.mocked(safeFetch).mockReset();
  vi.mocked(after).mockReset();
  // Nothing may bypass the guard through the global fetch.
  vi.stubGlobal('fetch', vi.fn());
});
afterEach(() => {
  expect(fetch).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});

describe('an endpoint and the key that made it', () => {
  it('sends nothing for an expired or revoked key, and to keyless endpoints as before', async () => {
    vi.mocked(safeFetch).mockResolvedValue(new Response('ok'));
    const past = new Date(Date.now() - 1000).toISOString();
    const soon = new Date(Date.now() + 60_000).toISOString();
    const row = (id: string, api_key: Row['api_key']) => ({
      id,
      url: `https://${id}.test/`,
      secret: 's',
      api_key,
    });
    await dispatchWebhookEvent(
      makeDb(
        [
          row('expired', { expires_at: past, revoked_at: null }),
          row('revoked', { expires_at: null, revoked_at: past }),
          row('keyless', null),
          row('live', { expires_at: soon, revoked_at: null }),
          row('lasting', { expires_at: null, revoked_at: null }),
        ],
        emptyCalls()
      ),
      'acc',
      'conversation.created',
      {}
    );
    expect(vi.mocked(safeFetch).mock.calls.map((c) => String(c[0]))).toEqual([
      'https://keyless.test/',
      'https://live.test/',
      'https://lasting.test/',
    ]);
  });
});

describe('dispatchWebhookEvent', () => {
  it('signs + POSTs (no redirect follow) and resets failure_count on success', async () => {
    const fetchMock = vi
      .mocked(safeFetch)
      .mockResolvedValue({ ok: true, status: 200 } as Response);
    const calls = emptyCalls();

    await dispatchWebhookEvent(
      makeDb([{ id: 'a', url: 'https://a.test/hook', secret: 's1' }], calls),
      'acct-1',
      'message.received',
      { x: 1 }
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, opts] = fetchMock.mock.calls[0] as [
      string,
      RequestInit & { headers: Record<string, string>; body: string },
    ];
    expect(url).toBe('https://a.test/hook');
    expect(opts.redirect).toBe('manual');
    expect(opts.headers['X-Taamul-Event']).toBe('message.received');
    expect(opts.headers['X-Taamul-Signature']).toMatch(
      /^t=\d+,v1=[0-9a-f]{64}$/
    );
    // Pre-rebrand header names still ship, carrying the identical
    // value, so receivers written against them keep verifying.
    expect(opts.headers['X-Wacrm-Event']).toBe('message.received');
    expect(opts.headers['X-Wacrm-Signature']).toBe(
      opts.headers['X-Taamul-Signature']
    );
    // Payload carries a dedupe id.
    expect(JSON.parse(opts.body).id).toMatch(/[0-9a-f-]{36}/);
    expect(calls.updates[0]).toMatchObject({
      id: 'a',
      payload: { failure_count: 0 },
    });
    expect(calls.rpcs).toHaveLength(0);
  });

  it('records an atomic failure (RPC) when the endpoint errors', async () => {
    vi.mocked(safeFetch).mockResolvedValue({
      ok: false,
      status: 500,
    } as Response);
    const calls = emptyCalls();

    await dispatchWebhookEvent(
      makeDb([{ id: 'b', url: 'https://b.test/hook', secret: 's2' }], calls),
      'acct-1',
      'message.received',
      {}
    );

    expect(calls.rpcs[0]).toEqual({
      name: 'record_webhook_failure',
      args: { endpoint_id: 'b', max_failures: MAX_CONSECUTIVE_FAILURES },
    });
    expect(calls.updates).toHaveLength(0);
  });

  it('blocks a non-public target (SSRF guard) without fetching', async () => {
    vi.mocked(isDeliverableUrl).mockResolvedValue(false);
    const fetchMock = vi.mocked(safeFetch);
    const calls = emptyCalls();

    await dispatchWebhookEvent(
      makeDb([{ id: 'c', url: 'https://127.0.0.1/hook', secret: 's3' }], calls),
      'acct-1',
      'message.received',
      {}
    );

    expect(fetchMock).not.toHaveBeenCalled();
    expect(calls.rpcs[0].name).toBe('record_webhook_failure');
  });

  it('says and logs when the endpoints could not be read, sending nothing', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const b: Record<string, unknown> = {};
    b.select = b.eq = () => b;
    b.contains = async () => ({ data: null, error: { message: 'db down' } });
    const down = { from: () => b } as unknown as SupabaseClient;
    expect(await deliverSigned(down, 'acct-1', 'contact.opted_out', {})).toBe(
      false
    );
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining('could not be read'),
      'db down'
    );
    expect(safeFetch).not.toHaveBeenCalled();
    log.mockRestore();
  });

  it('answers true once the endpoints were read, even when a POST fails', async () => {
    vi.mocked(safeFetch).mockResolvedValue({
      ok: false,
      status: 500,
    } as Response);
    const row = { id: 'b', url: 'https://b.test/hook', secret: 's2' };
    expect(
      await deliverSigned(
        makeDb([row], emptyCalls()),
        'acct-1',
        'contact.opted_out',
        {}
      )
    ).toBe(true);
  });

  it('does nothing when no endpoints are subscribed', async () => {
    const fetchMock = vi.mocked(safeFetch);
    const calls = emptyCalls();
    await dispatchWebhookEvent(
      makeDb([], calls),
      'acct-1',
      'message.received',
      {}
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(calls.rpcs).toHaveLength(0);
    expect(calls.updates).toHaveLength(0);
  });
});

describe('bounds', () => {
  const rows = (n: number, tag: string) =>
    Array.from({ length: n }, (_, i) => ({
      id: `${tag}${i}`,
      url: `https://${tag}${i}.test/`,
      secret: 's',
    }));

  it('a hung receiver holds two of its own workspace, and no other', async () => {
    const open: (() => void)[] = [];
    let now = 0;
    let most = 0;
    vi.mocked(safeFetch).mockImplementation(async (url) => {
      if (String(url).startsWith('https://slow')) {
        most = Math.max(most, ++now);
        await new Promise<void>((r) => open.push(r));
        now--;
      }
      return new Response('ok');
    });
    const slow = deliverSigned(
      makeDb(rows(50, 'slow'), emptyCalls()),
      'acct-slow',
      'contact.opted_out',
      {}
    );
    const calls = emptyCalls();
    await deliverSigned(
      makeDb(rows(3, 'fast'), calls),
      'acct-fast',
      'contact.opted_out',
      {}
    );
    expect(calls.updates).toHaveLength(3);
    const timer = setInterval(() => open.splice(0).forEach((r) => r()), 1);
    await slow;
    clearInterval(timer);
    expect(most).toBe(MAX_DELIVERIES_PER_ACCOUNT);
  });

  it('dispatch returns after its wait while the delivery goes on', async () => {
    vi.useFakeTimers();
    try {
      let release = () => {};
      vi.mocked(safeFetch).mockImplementation(async () => {
        await new Promise<void>((r) => (release = r));
        return new Response('ok');
      });
      const calls = emptyCalls();
      const done = dispatchWebhookEvent(
        makeDb(rows(1, 'late'), calls),
        'acct-late',
        'message.received',
        {}
      );
      await vi.advanceTimersByTimeAsync(DISPATCH_WAIT_MS);
      await done;
      expect(calls.updates).toHaveLength(0);
      release();
      await vi.advanceTimersByTimeAsync(0);
      expect(calls.updates).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  /** Receivers under https://held hang until `release()`. */
  function heldReceivers() {
    const open: (() => void)[] = [];
    let held = true;
    vi.mocked(safeFetch).mockImplementation(async (url) => {
      if (held && String(url).startsWith('https://held'))
        await new Promise<void>((r) => open.push(r));
      return new Response('ok');
    });
    return () => {
      held = false;
      open.splice(0).forEach((r) => r());
    };
  }
  const posted = (host: string) =>
    vi
      .mocked(safeFetch)
      .mock.calls.filter((c) => String(c[0]) === `https://${host}.test/`)
      .length;

  it('a full endpoint drops its own deliveries only, and says when nothing was sent', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const release = heldReceivers();
    const send = (rs: Row[]) =>
      deliverSigned(
        makeDb(rs, emptyCalls(), () => ({ data: { is_active: true } })),
        'acct-full',
        'contact.opted_out',
        {}
      );
    const [held] = rows(1, 'held');
    const [good] = rows(1, 'good');
    const waiting = Array.from(
      { length: MAX_WAITING_PER_ENDPOINT + MAX_DELIVERIES_PER_ACCOUNT },
      () => send([held])
    );
    await new Promise((r) => setTimeout(r, 0));
    expect(await send([held])).toBe(false);
    const both = send([held, good]);
    await new Promise((r) => setTimeout(r, 0));
    release();
    expect(await both).toBe(true);
    expect(posted('good0')).toBe(1);
    expect((await Promise.all(waiting)).every((sent) => sent)).toBe(true);
    expect(posted('held0')).toBe(waiting.length);
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });

  it('a workspace with its whole share waiting drops a delivery to any of its endpoints', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const release = heldReceivers();
    const send = (rs: Row[], acct = 'acct-share') =>
      deliverSigned(
        makeDb(rs, emptyCalls(), () => ({ data: { is_active: true } })),
        acct,
        'contact.opted_out',
        {}
      );
    // Two endpoints fill the share; the third has nothing waiting.
    const three = rows(3, 'held');
    const waiting = Array.from(
      { length: (MAX_WAITING_PER_ACCOUNT + MAX_DELIVERIES_PER_ACCOUNT) / 2 },
      () => send(three.slice(0, 2))
    );
    await new Promise((r) => setTimeout(r, 0));
    expect(await send(three.slice(2))).toBe(false);
    expect(await send(rows(1, 'fresh'))).toBe(false);
    // Another workspace is not refused.
    expect(await send(rows(1, 'elsewhere'), 'acct-share-other')).toBe(true);
    release();
    expect((await Promise.all(waiting)).every((sent) => sent)).toBe(true);
    expect(posted('fresh0')).toBe(0);
    expect(posted('held2')).toBe(0);
    expect(posted('held0') + posted('held1')).toBe(2 * waiting.length);
    warn.mockRestore();
  });

  it('a delivery whose endpoint cannot be read again is dropped and logged, and nothing sent is said', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const release = heldReceivers();
      const acct = 'acct-recheck-throws';
      const send = (rs: Row[], active?: () => unknown) =>
        deliverSigned(
          makeDb(rs, emptyCalls(), active),
          acct,
          'contact.opted_out',
          {}
        );
      const ahead = send(rows(MAX_DELIVERIES_PER_ACCOUNT, 'held'));
      await vi.advanceTimersByTimeAsync(0);
      const done = send(rows(1, 'waited'), () => {
        throw new Error('socket hang up');
      });
      await vi.advanceTimersByTimeAsync(RECHECK_AFTER_MS + 1);
      release();
      await vi.advanceTimersByTimeAsync(0);
      await ahead;
      expect(await done).toBe(false);
      expect(posted('waited0')).toBe(0);
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/1 deliveries/));
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it('an outbox delivery does not wait behind live events', async () => {
    const release = heldReceivers();
    const live = deliverSigned(
      makeDb(rows(5, 'held'), emptyCalls()),
      'acct-two-queues',
      'message.received',
      {}
    );
    await new Promise((r) => setTimeout(r, 0));
    const outbox = deliverSigned(
      makeDb(rows(1, 'outbox'), emptyCalls()),
      'acct-two-queues',
      'contact.opted_out',
      {},
      { outbox: true }
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(posted('outbox0')).toBe(1);
    release();
    await Promise.all([live, outbox]);
  });

  it.each([
    ['switched off', 1, { data: { is_active: false }, error: null }, 0, 1],
    ['deleted', 1, { data: null, error: null }, 0, 1],
    ['still on', 1, { data: { is_active: true }, error: null }, 1, 1],
    // Dropped: the admin may just have switched it off.
    ['not readable', 1, { data: null, error: { message: 'down' } }, 0, 1],
    // Not asked at all: an immediate send costs no read.
    ['hardly waiting', 0, { data: { is_active: false }, error: null }, 1, 0],
  ])(
    'an endpoint that waited and is %s',
    async (name, extra, answer, sent, reads) => {
      vi.useFakeTimers();
      try {
        const release = heldReceivers();
        const acct = `acct-recheck-${name}`;
        const send = (rs: Row[], active?: () => unknown) =>
          deliverSigned(
            makeDb(rs, emptyCalls(), active),
            acct,
            'contact.opted_out',
            {}
          );
        const ahead = send(rows(MAX_DELIVERIES_PER_ACCOUNT, 'held'));
        await vi.advanceTimersByTimeAsync(0);
        const read = vi.fn(() => answer);
        const done = send(rows(1, 'waited'), read);
        await vi.advanceTimersByTimeAsync(RECHECK_AFTER_MS + extra);
        expect(posted('waited0')).toBe(0);
        release();
        await vi.advanceTimersByTimeAsync(0);
        await Promise.all([ahead, done]);
        expect(posted('waited0')).toBe(sent);
        expect(read).toHaveBeenCalledTimes(reads);
      } finally {
        vi.useRealTimers();
      }
    }
  );

  it('hands what is left to the runtime when the wait is over, and not before', async () => {
    vi.useFakeTimers();
    try {
      const release = heldReceivers();
      const send = (tag: string) =>
        dispatchWebhookEvent(
          makeDb(rows(1, tag), emptyCalls()),
          'acct-after',
          'message.received',
          {}
        );
      await send('quick');
      expect(after).not.toHaveBeenCalled();
      const done = send('held');
      await vi.advanceTimersByTimeAsync(DISPATCH_WAIT_MS);
      await done;
      expect(after).toHaveBeenCalledTimes(1);
      let finished = false;
      void (vi.mocked(after).mock.calls[0][0] as Promise<unknown>).then(
        () => (finished = true)
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(finished).toBe(false);
      release();
      await vi.advanceTimersByTimeAsync(0);
      expect(finished).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not hold a restart for a receiver which never answers', async () => {
    vi.useFakeTimers();
    try {
      const release = heldReceivers();
      const done = dispatchWebhookEvent(
        makeDb(rows(1, 'held'), emptyCalls()),
        'acct-restart',
        'message.received',
        {}
      );
      await vi.advanceTimersByTimeAsync(DISPATCH_WAIT_MS);
      await done;
      let finished = false;
      void (vi.mocked(after).mock.calls[0][0] as Promise<unknown>).then(
        () => (finished = true)
      );
      await vi.advanceTimersByTimeAsync(AFTER_WAIT_MS - 1);
      const before = finished;
      await vi.advanceTimersByTimeAsync(1);
      release();
      expect([before, finished]).toEqual([false, true]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('logs how many deliveries are left when no runtime waits for them', async () => {
    vi.mocked(after).mockImplementation(() => {
      throw new Error('`after` was called outside a request scope');
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.useFakeTimers();
    try {
      const release = heldReceivers();
      const done = dispatchWebhookEvent(
        makeDb([...rows(1, 'quick'), ...rows(3, 'held')], emptyCalls()),
        'acct-no-after',
        'message.received',
        {}
      );
      await vi.advanceTimersByTimeAsync(DISPATCH_WAIT_MS);
      await done;
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('3 deliveries of account acct-no-after')
      );
      release();
      await vi.advanceTimersByTimeAsync(0);
    } finally {
      vi.useRealTimers();
      warn.mockRestore();
    }
  });
});
