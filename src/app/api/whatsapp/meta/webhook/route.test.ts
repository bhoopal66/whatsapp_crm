import { describe, it, expect, vi, beforeEach } from 'vitest';
import { FakeInbox } from '@/lib/whatsapp/webhook-inbox.fake';
import crypto from 'node:crypto';

/**
 * Scope: what this route OWNS — the subscription handshake, signature
 * verification, and resolving the account from the payload's phone
 * number id.
 *
 * Everything past that point is `lib/whatsapp/inbound-pipeline.ts`,
 * which is shared byte-for-byte with the Whapi route and covered by
 * `app/api/whatsapp/webhook/route.test.ts`. Re-testing the fan-out here
 * would duplicate ~900 lines of assertions for no extra coverage; what
 * IS asserted is that the pipeline gets called with the right channel.
 */

const APP_SECRET = 'test_app_secret';

const h = vi.hoisted(() => ({
  processMessage: vi.fn(),
  handleStatusUpdate: vi.fn(),
  handleTemplateWebhookChange: vi.fn(),
  screenWebhook: vi.fn(),
  confirmAccepted: vi.fn(),
  releaseAccepted: vi.fn(),
  /** Migration 264's functions; a fresh one per test. */
  inbox: null as unknown as FakeInbox,
  clientIp: vi.fn(),
  recordMetaMessageCosts: vi.fn(),
  recordGroupMessageCosts: vi.fn(),
  handleGroupWebhook: vi.fn(),
  /** Migration 188's RPCs (meta_health_event_record and friends). */
  rpc: vi.fn(),
  afterCallbacks: [] as (() => Promise<void> | void)[],
  state: {
    /** Rows `whatsapp_config` returns for provider='meta' lookups. */
    metaConfigs: [] as Record<string, unknown>[],
    /** Make one lookup answer a database error instead of rows. */
    failLookup: null as null | 'waba' | 'phone',
    /** The stored meta_number_state row, if any. */
    numberState: null as null | Record<string, unknown>,
  },
}));

vi.mock('next/server', async () => {
  const actual =
    await vi.importActual<typeof import('next/server')>('next/server');
  return {
    ...actual,
    after: (cb: () => Promise<void> | void) => {
      h.afterCallbacks.push(cb);
    },
  };
});

const alert = vi.hoisted(() => ({ ring: vi.fn(async () => {}) }));
vi.mock('@/lib/whatsapp/meta-health/alert', () => ({
  ringMetaNumberAlert: alert.ring,
}));

vi.mock('@/lib/whatsapp/inbound-pipeline', () => ({
  processMessage: h.processMessage,
  handleStatusUpdate: h.handleStatusUpdate,
}));

// Edge screening is its own module with its own tests; here it is a
// seam. By default every event is accepted with a claim token, which
// is the pre-screening behaviour the older tests describe.
vi.mock('@/lib/edge', () => ({
  clientIp: h.clientIp,
  screenWebhook: h.screenWebhook,
  confirmAccepted: h.confirmAccepted,
  releaseAccepted: h.releaseAccepted,
  ReplayGuard: class {},
  RateLimiter: class {},
  RpcSeenStore: class {},
  RpcRateStore: class {},
}));

vi.mock('@/lib/whatsapp/message-costs', () => ({
  recordMetaMessageCosts: h.recordMetaMessageCosts,
  recordGroupMessageCosts: h.recordGroupMessageCosts,
}));

vi.mock('@/lib/whatsapp/template-webhook', () => ({
  handleTemplateWebhookChange: h.handleTemplateWebhookChange,
  isTemplateWebhookField: (f: string) => f.startsWith('message_template_'),
}));

// The deal-room handler is a seam; its group/1:1 predicates stay real,
// because the normaliser shares them.
vi.mock('@/lib/deal-rooms/webhook', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/deal-rooms/webhook')>()),
  handleGroupWebhook: h.handleGroupWebhook,
}));

const lookups = vi.hoisted(() => ({ n: 0 }));

vi.mock('@/lib/whatsapp/encryption', () => ({
  // Identity, so fixtures can carry plaintext credentials; an `enc:`
  // prefix shows where a test needs to see that decryption happened.
  decrypt: (v: string) => v.replace(/^enc:/, ''),
  encrypt: (v: string) => v,
  isLegacyFormat: () => false,
}));

vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({
    rpc: (fn: string, args: Record<string, unknown>) =>
      fn.startsWith('webhook_inbox_') ? h.inbox.rpc(fn, args) : h.rpc(fn, args),
    from: (table: string) => {
      if (table === 'meta_number_state') {
        const s: Record<string, unknown> = {
          select: () => s,
          eq: () => s,
          maybeSingle: async () => ({ data: h.state.numberState, error: null }),
        };
        return s;
      }
      // Honours eq/in, so a lookup by phone_number_id or waba_id only
      // finds the rows that really match — the tenancy tests rely on it.
      let rows = [...h.state.metaConfigs];
      let byWaba = false;
      const failure = { data: null, error: { message: 'connection lost' } };
      const b: Record<string, unknown> = {
        select: () => b,
        eq: (col: string, val: unknown) => {
          rows = rows.filter((r) => r[col] === val);
          return b;
        },
        in: (col: string, vals: unknown[]) => {
          byWaba = true;
          rows = rows.filter((r) => vals.includes(r[col]));
          return b;
        },
        // The secret index's paged read.
        filter: () => b,
        order: () => b,
        limit: () => b,
        abortSignal: () => b,
        gt: (col: string, val: string) => {
          rows = rows.filter((r) => String(r[col]) > val);
          return b;
        },
        // The phone_number_id lookup.
        maybeSingle: async () => (
          lookups.n++,
          h.state.failLookup === 'phone'
            ? failure
            : { data: rows[0] ?? null, error: null }
        ),
        // The WABA lookup and the verify-token / app-secret scans await
        // the builder directly; only the WABA lookup uses `in`.
        then: (resolve: (r: unknown) => unknown) =>
          resolve(
            byWaba && h.state.failLookup === 'waba'
              ? failure
              : { data: rows, error: null }
          ),
      };
      return b;
    },
  }),
}));

vi.mock('@/lib/supabase/urls', () => ({
  serverSupabaseUrl: () => 'https://db.example.supabase.co',
}));

const CONFIG = {
  id: 'cfg-meta',
  account_id: 'acc-1',
  user_id: 'user-1',
  provider: 'meta',
  label: 'Marketing',
  phone_number_id: '109876543210',
  waba_id: '102290129340398',
  access_token: 'meta-token',
  app_secret: APP_SECRET,
  verify_token: 'my-verify-token',
  is_primary: false,
  mirror_inbound_media: true,
  status: 'connected',
};

function sign(body: string, secret = APP_SECRET): string {
  return (
    'sha256=' + crypto.createHmac('sha256', secret).update(body).digest('hex')
  );
}

function messagePayload(phoneNumberId = '109876543210') {
  return {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: 'W1',
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: { phone_number_id: phoneNumberId },
              contacts: [{ wa_id: '15551234567', profile: { name: 'Jane' } }],
              messages: [
                {
                  id: 'wamid.ABC',
                  from: '15551234567',
                  timestamp: '1712995245',
                  type: 'text',
                  text: { body: 'hello' },
                },
              ],
            },
          },
        ],
      },
    ],
  };
}

function post(payload: unknown, signature: string | null) {
  const body = JSON.stringify(payload);
  return new Request('https://crm.example.com/api/whatsapp/meta/webhook', {
    method: 'POST',
    headers: signature
      ? { 'content-type': 'application/json', 'x-hub-signature-256': signature }
      : { 'content-type': 'application/json' },
    body,
  });
}

type Outcome = 'accept' | 'duplicate' | 'rate_limited' | 'ip_limited';
type ScreenInputArg = {
  ip: string | undefined;
  events: { key: string; senderKey?: string; kind: string }[];
};

/** Keys of every claim handed to the mock, in order. */
const keysOf = (fn: typeof h.confirmAccepted) =>
  fn.mock.calls.flatMap((c) => (c[1] as { key: string }[]).map((d) => d.key));

/** A screenWebhook stand-in deciding each event by its key. */
function screenAs(outcomeOf: (key: string) => Outcome) {
  return async (_ctx: unknown, input: ScreenInputArg) => ({
    status: 200 as const,
    decisions: input.events.map((e) => {
      const outcome = outcomeOf(e.key);
      return outcome === 'accept'
        ? { key: e.key, outcome, claimToken: `tok:${e.key}` }
        : { key: e.key, outcome };
    }),
  });
}

async function runAfterCallbacks() {
  const cbs = [...h.afterCallbacks];
  h.afterCallbacks.length = 0;
  for (const cb of cbs) await cb();
}

beforeEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  h.afterCallbacks.length = 0;
  h.state.metaConfigs = [CONFIG];
  h.state.failLookup = null;
  h.state.numberState = null;
  h.rpc.mockImplementation(async (fn: string) =>
    fn === 'meta_number_state_set'
      ? { data: '2026-11-10T00:00:00.000001Z', error: null }
      : { data: true, error: null }
  );
  h.screenWebhook.mockImplementation(screenAs(() => 'accept'));
  h.confirmAccepted.mockResolvedValue({ unconfirmed: [] });
  h.clientIp.mockReturnValue('203.0.113.7');
  h.inbox = new FakeInbox();
  h.handleStatusUpdate.mockResolvedValue({ matched: true, failed: false });
  h.recordMetaMessageCosts.mockResolvedValue([]);
  h.recordGroupMessageCosts.mockResolvedValue([]);
  process.env.META_APP_SECRET = APP_SECRET;
  delete process.env.META_VERIFY_TOKEN;
});

describe('GET — Meta subscription handshake', () => {
  it('echoes hub.challenge as bare text/plain when the token matches', async () => {
    const { GET } = await import('./route');
    const res = await GET(
      new Request(
        'https://crm.example.com/api/whatsapp/meta/webhook?hub.mode=subscribe&hub.verify_token=my-verify-token&hub.challenge=1158201444'
      )
    );
    expect(res.status).toBe(200);
    // A JSON wrapper fails verification in the App dashboard with no
    // useful error, so the exact body and content type both matter.
    expect(await res.text()).toBe('1158201444');
    expect(res.headers.get('content-type')).toContain('text/plain');
  });

  it('accepts META_VERIFY_TOKEN for a single-app self-host', async () => {
    h.state.metaConfigs = [];
    process.env.META_VERIFY_TOKEN = 'env-token';
    const { GET } = await import('./route');
    const res = await GET(
      new Request(
        'https://crm.example.com/api/whatsapp/meta/webhook?hub.mode=subscribe&hub.verify_token=env-token&hub.challenge=99'
      )
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('99');
  });

  it('rejects an unrecognised verify token', async () => {
    const { GET } = await import('./route');
    const res = await GET(
      new Request(
        'https://crm.example.com/api/whatsapp/meta/webhook?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=99'
      )
    );
    expect(res.status).toBe(403);
  });

  it('answers a plain probe without leaking anything', async () => {
    const { GET } = await import('./route');
    const res = await GET(
      new Request('https://crm.example.com/api/whatsapp/meta/webhook')
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.provider).toBe('meta');
    expect(JSON.stringify(body)).not.toContain(APP_SECRET);
  });
});

describe('POST — signature verification', () => {
  it('processes a correctly signed callback', async () => {
    const payload = messagePayload();
    const body = JSON.stringify(payload);
    const { POST } = await import('./route');

    const res = await POST(post(payload, sign(body)));
    expect(res.status).toBe(200);

    // Work happens in after(), so nothing has run yet.
    expect(h.processMessage).not.toHaveBeenCalled();
    await runAfterCallbacks();

    expect(h.processMessage).toHaveBeenCalledTimes(1);
    const [message, accountId, userId, channel] =
      h.processMessage.mock.calls[0];
    expect(message).toMatchObject({ id: 'wamid.ABC', text: 'hello' });
    expect(accountId).toBe('acc-1');
    expect(userId).toBe('user-1');
    // The pipeline stamps messages.provider from this.
    expect(channel).toMatchObject({
      provider: 'meta',
      accountId: 'acc-1',
      phoneNumberId: '109876543210',
      accessToken: 'meta-token',
    });
  });

  it('rejects a callback with a bad signature and runs nothing', async () => {
    const payload = messagePayload();
    const { POST } = await import('./route');

    const res = await POST(
      post(payload, sign(JSON.stringify(payload), 'wrong-secret'))
    );
    expect(res.status).toBe(401);
    await runAfterCallbacks();
    expect(h.processMessage).not.toHaveBeenCalled();
  });

  it('rejects a callback with no signature header at all', async () => {
    const { POST } = await import('./route');
    const res = await POST(post(messagePayload(), null));
    expect(res.status).toBe(401);
    await runAfterCallbacks();
    expect(h.processMessage).not.toHaveBeenCalled();
  });

  it('rejects when the body was altered after signing', async () => {
    // Signature is over the exact bytes; a tampered body must not pass.
    const original = JSON.stringify(messagePayload());
    const signature = sign(original);
    const tampered = JSON.parse(original);
    tampered.entry[0].changes[0].value.messages[0].text.body =
      'transfer $10000';

    const { POST } = await import('./route');
    const res = await POST(post(tampered, signature));
    expect(res.status).toBe(401);
  });
});

describe('POST — tenancy', () => {
  it('ignores (200) a payload for a phone number id we do not have', async () => {
    h.state.metaConfigs = [];
    const payload = messagePayload('999999999');
    const { POST } = await import('./route');

    const res = await POST(post(payload, sign(JSON.stringify(payload))));
    // 200, not 4xx: Meta retries failures and eventually disables the
    // subscription, and this payload will never become deliverable.
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'ignored' });
    await runAfterCallbacks();
    expect(h.processMessage).not.toHaveBeenCalled();
  });

  it('summarises dropped callbacks per id instead of logging every POST', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // Unique to this test: the tally is module state and outlives a test.
    const payload = {
      object: 'whatsapp_business_account',
      entry: [
        {
          id: 'OTHER_WABA',
          changes: [
            {
              field: 'messages',
              value: {
                metadata: { phone_number_id: '819779421230083' },
                messages: messagePayload().entry[0].changes[0].value.messages,
                statuses: [
                  { id: 'wamid.S1', status: 'sent', recipient_id: '1' },
                  { id: 'wamid.S2', status: 'read', recipient_id: '1' },
                ],
              },
            },
          ],
        },
      ],
    };
    // Signed with the app secret stored on the CONNECTED row, and no
    // environment secret: the tally says this app delivered it.
    delete process.env.META_APP_SECRET;
    const { POST } = await import('./route');

    const first = await POST(post(payload, sign(JSON.stringify(payload))));
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ status: 'ignored' });
    const lines = warn.mock.calls.map((c) => String(c[0]));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(
      'dropped 1 callback for unconnected phone_number_id "819779421230083"'
    );
    expect(lines[0]).toContain(
      '1 message, 2 statuses (1/1 signed by this app)'
    );

    // Within the hour: still 200, but nothing more in the log.
    const second = await POST(post(payload, 'sha256=deadbeef'));
    expect(second.status).toBe(200);
    expect(warn).toHaveBeenCalledTimes(1);
    await runAfterCallbacks();
    expect(h.processMessage).not.toHaveBeenCalled();
  });

  it('ignores a payload carrying no phone_number_id', async () => {
    const payload = {
      object: 'whatsapp_business_account',
      entry: [{ changes: [] }],
    };
    const { POST } = await import('./route');
    const res = await POST(post(payload, sign(JSON.stringify(payload))));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'ignored' });
  });

  it('ignores a non-string phone_number_id instead of throwing', async () => {
    // Read before any signature check. A number used to reach the drop
    // tally's slice() and throw: a 500 and a stack trace per POST.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const payload = {
      entry: [
        {
          changes: [
            {
              field: 'messages',
              value: { metadata: { phone_number_id: 12345 } },
            },
          ],
        },
      ],
    };
    const { POST } = await import('./route');
    const res = await POST(post(payload, null));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'ignored' });
    expect(warn.mock.calls.map((c) => String(c[0]))).toEqual([
      '[meta-webhook] callback carried no phone_number_id; ignoring',
    ]);
  });

  it.each([
    ['null', 'null'],
    ['an entry that is not an array', '{"entry":5}'],
    ['a null entry', '{"entry":[null]}'],
    ['a null change', '{"entry":[{"changes":[null]}]}'],
    ['changes that are not an array', '{"entry":[{"changes":5}]}'],
    [
      'an object entry id',
      '{"entry":[{"id":{"toString":null},"changes":[{"field":"message_template_status_update"}]}]}',
    ],
  ])('ignores a body with %s instead of throwing', async (_, body) => {
    // Read before any signature check: each of these threw on the
    // first property read — a 500 and a stack trace per forged POST.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { POST } = await import('./route');
    const res = await POST(
      new Request('https://crm.example.com/api/whatsapp/meta/webhook', {
        method: 'POST',
        body,
      })
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'ignored' });
    expect(warn.mock.calls.map((c) => String(c[0]))).toEqual([
      '[meta-webhook] callback is not a webhook payload; ignoring',
    ]);
    expect(error).not.toHaveBeenCalled();
    await runAfterCallbacks();
    expect(h.processMessage).not.toHaveBeenCalled();
  });

  it('answers 503, not "not connected", when the number lookup fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.state.failLookup = 'phone';
    const payload = messagePayload();
    const { POST } = await import('./route');

    const res = await POST(post(payload, sign(JSON.stringify(payload))));
    // A 200 here was never redelivered: the connected number's message
    // was lost, and the tally named it an "unconnected" number.
    expect(res.status).toBe(503);
    expect(String(error.mock.calls[0][0])).toContain('config lookup failed');
    expect(warn).not.toHaveBeenCalled();
    expect(h.afterCallbacks).toHaveLength(0);

    // Meta's retry, once the database answers again, goes through.
    h.state.failLookup = null;
    const retry = await POST(post(payload, sign(JSON.stringify(payload))));
    expect(retry.status).toBe(200);
    await runAfterCallbacks();
    expect(h.processMessage).toHaveBeenCalledTimes(1);
  });

  it('rejects malformed JSON before doing anything else', async () => {
    const { POST } = await import('./route');
    const res = await POST(
      new Request('https://crm.example.com/api/whatsapp/meta/webhook', {
        method: 'POST',
        body: 'not json',
      })
    );
    expect(res.status).toBe(400);
  });
});

describe('POST — delivery statuses and template callbacks', () => {
  it('forwards statuses to the shared ladder handler', async () => {
    const payload = {
      object: 'whatsapp_business_account',
      entry: [
        {
          id: 'W1',
          changes: [
            {
              field: 'messages',
              value: {
                metadata: { phone_number_id: '109876543210' },
                statuses: [
                  {
                    id: 'wamid.OUT',
                    status: 'delivered',
                    timestamp: '1712995245',
                    recipient_id: '15551234567',
                  },
                ],
              },
            },
          ],
        },
      ],
    };
    const { POST } = await import('./route');
    await POST(post(payload, sign(JSON.stringify(payload))));
    await runAfterCallbacks();

    expect(h.handleStatusUpdate).toHaveBeenCalledTimes(1);
    expect(h.handleStatusUpdate.mock.calls[0][0]).toMatchObject({
      messageId: 'wamid.OUT',
      status: 'delivered',
    });
  });

  it('routes a template review result to the template handler, not the inbox', async () => {
    const payload = {
      object: 'whatsapp_business_account',
      entry: [
        {
          id: CONFIG.waba_id,
          changes: [
            {
              field: 'message_template_status_update',
              value: {
                event: 'APPROVED',
                message_template_name: 'order_update',
              },
            },
          ],
        },
      ],
    };
    const { POST } = await import('./route');
    const res = await POST(post(payload, sign(JSON.stringify(payload))));
    expect(res.status).toBe(200);
    await runAfterCallbacks();

    expect(h.handleTemplateWebhookChange).toHaveBeenCalledTimes(1);
    // Scoped to the account that owns the WABA.
    expect(h.handleTemplateWebhookChange.mock.calls[0][2]).toBe('acc-1');
    expect(h.processMessage).not.toHaveBeenCalled();
  });

  function templatePayload(wabaId: string) {
    return {
      object: 'whatsapp_business_account',
      entry: [
        {
          id: wabaId,
          changes: [
            {
              field: 'message_template_status_update',
              value: { event: 'REJECTED', message_template_id: '777' },
            },
          ],
        },
      ],
    };
  }

  it("refuses a template callback signed with another tenant's secret", async () => {
    // The victim's WABA is connected with the victim's secret; the
    // attacker signs with their own (also stored) secret.
    h.state.metaConfigs = [
      { ...CONFIG, account_id: 'victim', app_secret: 'victim_secret' },
      {
        ...CONFIG,
        id: 'cfg-attacker',
        account_id: 'attacker',
        waba_id: 'ATTACKER_WABA',
        app_secret: 'attacker_secret',
      },
    ];
    const payload = templatePayload(CONFIG.waba_id);
    const { POST } = await import('./route');
    const res = await POST(
      post(payload, sign(JSON.stringify(payload), 'attacker_secret'))
    );
    expect(res.status).toBe(401);
    await runAfterCallbacks();
    expect(h.handleTemplateWebhookChange).not.toHaveBeenCalled();
  });

  it('applies an entry only to the account whose secret verified it', async () => {
    h.state.metaConfigs = [
      { ...CONFIG, account_id: 'victim', app_secret: 'victim_secret' },
      {
        ...CONFIG,
        id: 'cfg-attacker',
        account_id: 'attacker',
        waba_id: 'ATTACKER_WABA',
        app_secret: 'attacker_secret',
      },
    ];
    // Attacker's own WABA entry plus a smuggled entry for the victim's.
    const payload = {
      object: 'whatsapp_business_account',
      entry: [
        ...templatePayload('ATTACKER_WABA').entry,
        ...templatePayload(CONFIG.waba_id).entry,
      ],
    };
    const { POST } = await import('./route');
    const res = await POST(
      post(payload, sign(JSON.stringify(payload), 'attacker_secret'))
    );
    expect(res.status).toBe(200);
    await runAfterCallbacks();
    expect(h.handleTemplateWebhookChange).toHaveBeenCalledTimes(1);
    expect(h.handleTemplateWebhookChange.mock.calls[0][2]).toBe('attacker');
  });

  it('acknowledges but ignores a genuine callback for a WABA not connected here', async () => {
    h.state.metaConfigs = [];
    const payload = templatePayload('SOMEONE_ELSES_WABA');
    const { POST } = await import('./route');
    const res = await POST(post(payload, sign(JSON.stringify(payload))));
    expect(res.status).toBe(200);
    await runAfterCallbacks();
    expect(h.handleTemplateWebhookChange).not.toHaveBeenCalled();
  });

  it('rejects an unsigned template callback for a WABA connected here', async () => {
    const payload = {
      object: 'whatsapp_business_account',
      entry: [
        {
          id: CONFIG.waba_id,
          changes: [{ field: 'message_template_status_update', value: {} }],
        },
      ],
    };
    const { POST } = await import('./route');
    const res = await POST(post(payload, 'sha256=deadbeef'));
    expect(res.status).toBe(401);
    await runAfterCallbacks();
    expect(h.handleTemplateWebhookChange).not.toHaveBeenCalled();
  });

  it('acknowledges an unknown WABA without META_APP_SECRET, checking no signature', async () => {
    // Production keeps the app secret on the row and never sets the
    // environment variable. This used to verify against it anyway and
    // answer 401, which Meta retries until it disables the subscription.
    delete process.env.META_APP_SECRET;
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const payload = templatePayload('SOMEONE_ELSES_WABA');
    const { POST } = await import('./route');
    const res = await POST(post(payload, sign(JSON.stringify(payload))));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'ignored' });
    // No "[webhook] no Meta app secret available" — the verifier never ran.
    expect(error).not.toHaveBeenCalled();
    await runAfterCallbacks();
    expect(h.handleTemplateWebhookChange).not.toHaveBeenCalled();
  });

  it('acknowledges an unsigned callback for an unknown WABA, touching nothing', async () => {
    const payload = templatePayload('SOMEONE_ELSES_WABA');
    const { POST } = await import('./route');
    const res = await POST(post(payload, null));
    expect(res.status).toBe(200);
    await runAfterCallbacks();
    expect(h.handleTemplateWebhookChange).not.toHaveBeenCalled();
  });

  it.each([
    [
      'message_template_quality_update',
      { message_template_id: '777', new_quality_score: 'YELLOW' },
    ],
    [
      'message_template_components_update',
      { message_template_id: '777', message_template_name: 'order_update' },
    ],
  ])(
    'routes a %s-only callback to the template handler',
    async (field, value) => {
      // These carry no phone_number_id; they used to fall through to the
      // message path and be dropped as "no phone_number_id".
      const payload = {
        object: 'whatsapp_business_account',
        entry: [{ id: CONFIG.waba_id, changes: [{ field, value }] }],
      };
      const { POST } = await import('./route');
      const res = await POST(post(payload, sign(JSON.stringify(payload))));
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ status: 'received' });
      await runAfterCallbacks();

      expect(h.handleTemplateWebhookChange).toHaveBeenCalledTimes(1);
      const [change, , accountId] = h.handleTemplateWebhookChange.mock.calls[0];
      expect(change).toMatchObject({ field, value });
      expect(accountId).toBe('acc-1');
      expect(h.processMessage).not.toHaveBeenCalled();
    }
  );

  it('answers 503, not "ignored", when the WABA lookup fails', async () => {
    // As in production: the secret lives on the row, not the env.
    delete process.env.META_APP_SECRET;
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.state.failLookup = 'waba';
    const payload = templatePayload(CONFIG.waba_id);
    const { POST } = await import('./route');

    const res = await POST(post(payload, sign(JSON.stringify(payload))));
    // "ignored" left the template PENDING until a manual sync.
    expect(res.status).toBe(503);
    expect(String(error.mock.calls[0][0])).toContain(
      'template WABA lookup failed'
    );
    await runAfterCallbacks();
    expect(h.handleTemplateWebhookChange).not.toHaveBeenCalled();
  });

  it('still ignores a WABA-level field that is not a template event', async () => {
    const payload = {
      object: 'whatsapp_business_account',
      entry: [
        {
          id: CONFIG.waba_id,
          changes: [{ field: 'account_update', value: { event: 'X' } }],
        },
      ],
    };
    const { POST } = await import('./route');
    const res = await POST(post(payload, sign(JSON.stringify(payload))));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'ignored' });
    await runAfterCallbacks();
    expect(h.handleTemplateWebhookChange).not.toHaveBeenCalled();
  });
});

describe('POST — a batch mixing template changes and messages', () => {
  const qualityChange = {
    field: 'message_template_quality_update',
    value: { message_template_id: '777', new_quality_score: 'YELLOW' },
  };

  function mixedPayload(templateWabaId: string) {
    const messages = messagePayload();
    return {
      object: 'whatsapp_business_account',
      entry: [
        { ...messages.entry[0], id: CONFIG.waba_id },
        { id: templateWabaId, changes: [qualityChange] },
      ],
    };
  }

  it('processes both halves of a signed mixed body', async () => {
    const payload = mixedPayload(CONFIG.waba_id);
    const { POST } = await import('./route');
    const res = await POST(post(payload, sign(JSON.stringify(payload))));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'received' });
    await runAfterCallbacks();

    // The template change used to return early and take the customer's
    // message down with it, answered 200 and never redelivered.
    expect(h.processMessage).toHaveBeenCalledTimes(1);
    expect(h.processMessage.mock.calls[0][0]).toMatchObject({
      id: 'wamid.ABC',
    });
    expect(h.handleTemplateWebhookChange).toHaveBeenCalledTimes(1);
    expect(h.handleTemplateWebhookChange.mock.calls[0][0]).toMatchObject(
      qualityChange
    );
    expect(h.handleTemplateWebhookChange.mock.calls[0][2]).toBe('acc-1');
  });

  it('processes both kinds of change in one entry', async () => {
    const messages = messagePayload();
    const payload = {
      object: 'whatsapp_business_account',
      entry: [
        {
          id: CONFIG.waba_id,
          changes: [...messages.entry[0].changes, qualityChange],
        },
      ],
    };
    const { POST } = await import('./route');
    const res = await POST(post(payload, sign(JSON.stringify(payload))));
    expect(res.status).toBe(200);
    await runAfterCallbacks();
    expect(h.processMessage).toHaveBeenCalledTimes(1);
    expect(h.handleTemplateWebhookChange).toHaveBeenCalledTimes(1);
  });

  it('keeps the messages when the template change is for a WABA not connected here', async () => {
    const payload = mixedPayload('CREDIT_REVIEW_WABA');
    const { POST } = await import('./route');
    const res = await POST(post(payload, sign(JSON.stringify(payload))));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'received' });
    await runAfterCallbacks();
    expect(h.processMessage).toHaveBeenCalledTimes(1);
    expect(h.handleTemplateWebhookChange).not.toHaveBeenCalled();
  });

  it('answers 401 when one half fails verification, still running the half that passed', async () => {
    // The template entry names another account's WABA, whose own secret
    // did not sign this body. Meta retries the 401; the verified half
    // is queued anyway, and replaying it is idempotent.
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    h.state.metaConfigs = [
      CONFIG,
      {
        ...CONFIG,
        id: 'cfg-other',
        account_id: 'acc-2',
        phone_number_id: '555',
        waba_id: 'OTHER_WABA',
        app_secret: 'other_secret',
      },
    ];
    const payload = mixedPayload('OTHER_WABA');
    const { POST } = await import('./route');
    const res = await POST(post(payload, sign(JSON.stringify(payload))));
    expect(res.status).toBe(401);
    await runAfterCallbacks();
    expect(h.processMessage).toHaveBeenCalledTimes(1);
    expect(h.processMessage.mock.calls[0][1]).toBe('acc-1');
    expect(h.handleTemplateWebhookChange).not.toHaveBeenCalled();
  });

  it('answers 503 and runs neither half when a lookup fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    h.state.failLookup = 'waba';
    const payload = mixedPayload(CONFIG.waba_id);
    const { POST } = await import('./route');
    const res = await POST(post(payload, sign(JSON.stringify(payload))));
    expect(res.status).toBe(503);
    await runAfterCallbacks();
    expect(h.processMessage).not.toHaveBeenCalled();
    expect(h.handleTemplateWebhookChange).not.toHaveBeenCalled();
  });
});

describe('POST — edge screening', () => {
  const MSG_KEY = 'msg:109876543210:wamid.ABC';

  /** One number, the given messages plus one delivery receipt. */
  function deliveryPayload(messages: Record<string, unknown>[]) {
    const payload = messagePayload();
    const value = payload.entry[0].changes[0].value as Record<string, unknown>;
    value.messages = messages;
    value.statuses = [
      {
        id: 'wamid.OUT',
        status: 'delivered',
        timestamp: '1712995245',
        recipient_id: '15551234567',
      },
    ];
    return payload;
  }

  function textMessage(id: string, from = '15551234567') {
    return {
      id,
      from,
      timestamp: '1712995245',
      type: 'text',
      text: { body: id },
    };
  }

  it('screens a two-number batch in ONE call, with number-scoped keys', async () => {
    // One app, two numbers in two accounts. The same wamid on both must
    // be two claims: an unscoped key would let one tenant's callback
    // pre-claim the other's message.
    h.state.metaConfigs = [
      CONFIG,
      { ...CONFIG, id: 'cfg-2', account_id: 'acc-2', phone_number_id: '555' },
    ];
    const first = deliveryPayload([textMessage('wamid.ABC')]);
    const second = messagePayload('555');
    const payload = {
      object: 'whatsapp_business_account',
      entry: [...first.entry, ...second.entry],
    };
    const { POST } = await import('./route');
    const req = post(payload, sign(JSON.stringify(payload)));
    const res = await POST(req);
    expect(res.status).toBe(200);

    expect(h.screenWebhook).toHaveBeenCalledTimes(1);
    expect(h.clientIp).toHaveBeenCalledWith(req.headers);
    expect(h.screenWebhook.mock.calls[0][1]).toEqual({
      ip: '203.0.113.7',
      events: [
        { key: 'status:109876543210:wamid.OUT:delivered', kind: 'status' },
        {
          key: MSG_KEY,
          senderKey: `${h.state.metaConfigs[0].id}:15551234567`,
          kind: 'message',
        },
        {
          key: 'msg:555:wamid.ABC',
          senderKey: `${h.state.metaConfigs[1].id}:15551234567`,
          kind: 'message',
        },
      ],
    });

    await runAfterCallbacks();
    expect(h.processMessage.mock.calls.map((c) => c[1])).toEqual([
      'acc-1',
      'acc-2',
    ]);
  });

  it('answers 503 and queues nothing while an event is in flight elsewhere', async () => {
    h.screenWebhook.mockResolvedValue({ status: 503, decisions: [] });
    const payload = deliveryPayload([textMessage('wamid.ABC')]);
    const { POST } = await import('./route');

    const res = await POST(post(payload, sign(JSON.stringify(payload))));
    // Meta redelivers a 5xx; by then the other delivery has confirmed
    // (a duplicate) or its lease has lapsed (processed).
    expect(res.status).toBe(503);
    expect(h.afterCallbacks).toHaveLength(0);
    expect(h.processMessage).not.toHaveBeenCalled();
    expect(h.handleStatusUpdate).not.toHaveBeenCalled();
    expect(h.confirmAccepted).not.toHaveBeenCalled();
  });

  it('still runs the verified template half of a mixed body on a 503', async () => {
    h.screenWebhook.mockResolvedValue({ status: 503, decisions: [] });
    const messages = messagePayload();
    const quality = {
      field: 'message_template_quality_update',
      value: { message_template_id: '777', new_quality_score: 'YELLOW' },
    };
    const payload = {
      object: 'whatsapp_business_account',
      entry: [
        { ...messages.entry[0], id: CONFIG.waba_id },
        { id: CONFIG.waba_id, changes: [quality] },
      ],
    };
    const { POST } = await import('./route');
    const res = await POST(post(payload, sign(JSON.stringify(payload))));
    expect(res.status).toBe(503);
    await runAfterCallbacks();
    expect(h.handleTemplateWebhookChange).toHaveBeenCalledTimes(1);
    expect(h.handleTemplateWebhookChange.mock.calls[0][2]).toBe('acc-1');
    expect(h.processMessage).not.toHaveBeenCalled();
    expect(h.confirmAccepted).not.toHaveBeenCalled();
  });

  it('skips duplicates, logging the count once', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    h.screenWebhook.mockImplementation(
      screenAs((key) =>
        key === MSG_KEY || key.startsWith('status:') ? 'duplicate' : 'accept'
      )
    );
    const payload = deliveryPayload([
      textMessage('wamid.ABC'),
      textMessage('wamid.NEW'),
    ]);
    const { POST } = await import('./route');
    const res = await POST(post(payload, sign(JSON.stringify(payload))));
    expect(res.status).toBe(200);
    await runAfterCallbacks();

    expect(h.processMessage).toHaveBeenCalledTimes(1);
    expect(h.processMessage.mock.calls[0][0]).toMatchObject({
      id: 'wamid.NEW',
    });
    expect(h.handleStatusUpdate).not.toHaveBeenCalled();
    expect(warn.mock.calls.map((c) => String(c[0]))).toEqual([
      '[meta-webhook] skipped 2 duplicate and 0 IP-limited event(s)',
    ]);
    // Costing still sees the receipt; its ledger ignores a replay.
    expect(h.recordMetaMessageCosts).toHaveBeenCalledTimes(1);
  });

  it('persists a rate-limited message without fan-out', async () => {
    h.screenWebhook.mockImplementation(
      screenAs((key) => (key === MSG_KEY ? 'rate_limited' : 'accept'))
    );
    const payload = deliveryPayload([textMessage('wamid.ABC')]);
    const { POST } = await import('./route');
    await POST(post(payload, sign(JSON.stringify(payload))));
    await runAfterCallbacks();

    expect(h.processMessage).toHaveBeenCalledTimes(1);
    expect(h.processMessage.mock.calls[0][0]).toMatchObject({
      id: 'wamid.ABC',
    });
    expect(h.processMessage.mock.calls[0][5]).toEqual({
      onPersistFailure: 'throw',
      fanOut: false,
    });
  });

  it('processes an accepted message with the default options', async () => {
    h.screenWebhook.mockImplementation(
      screenAs((key) => (key === MSG_KEY ? 'rate_limited' : 'accept'))
    );
    const payload = deliveryPayload([
      textMessage('wamid.ABC'),
      textMessage('wamid.NEW', '15550000000'),
    ]);
    const { POST } = await import('./route');
    await POST(post(payload, sign(JSON.stringify(payload))));
    await runAfterCallbacks();

    expect(h.processMessage).toHaveBeenCalledTimes(2);
    const accepted = h.processMessage.mock.calls[1];
    expect(accepted[0]).toMatchObject({ id: 'wamid.NEW' });
    expect(accepted[5]).toEqual({ onPersistFailure: 'throw' });
    expect(h.handleStatusUpdate).toHaveBeenCalledTimes(1);
  });

  it('confirms the accepted claims only after processing', async () => {
    const payload = deliveryPayload([textMessage('wamid.ABC')]);
    const { POST } = await import('./route');
    await POST(post(payload, sign(JSON.stringify(payload))));
    // Nothing is persisted before after() runs, so nothing is confirmed.
    expect(h.confirmAccepted).not.toHaveBeenCalled();
    await runAfterCallbacks();

    // One claim per event; the last call is the deal rooms', none here.
    const decisions = h.confirmAccepted.mock.calls.flatMap((c) => c[1]);
    const STATUS_KEY = 'status:109876543210:wamid.OUT:delivered';
    expect(decisions).toEqual([
      { key: STATUS_KEY, outcome: 'accept', claimToken: `tok:${STATUS_KEY}` },
      { key: MSG_KEY, outcome: 'accept', claimToken: `tok:${MSG_KEY}` },
    ]);
    const confirmedAt = h.confirmAccepted.mock.invocationCallOrder[1];
    expect(h.processMessage.mock.invocationCallOrder[0]).toBeLessThan(
      confirmedAt
    );
    expect(h.handleStatusUpdate.mock.invocationCallOrder[0]).toBeLessThan(
      confirmedAt
    );
  });

  it('answers 503, gives the claims back and processes nothing when recording fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    h.inbox.errors.record = { code: '57014' };
    const payload = deliveryPayload([textMessage('wamid.ABC')]);
    const { POST } = await import('./route');
    const res = await POST(post(payload, sign(JSON.stringify(payload))));
    await runAfterCallbacks();

    expect(res.status).toBe(503);
    expect(keysOf(h.releaseAccepted)).toHaveLength(2);
    expect(h.processMessage).not.toHaveBeenCalled();
    expect(h.handleStatusUpdate).not.toHaveBeenCalled();
    expect(h.recordMetaMessageCosts).not.toHaveBeenCalled();
  });

  it('processes as before while migration 264 is missing', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    h.inbox.missing();
    const payload = deliveryPayload([textMessage('wamid.ABC')]);
    const { POST } = await import('./route');
    const res = await POST(post(payload, sign(JSON.stringify(payload))));
    await runAfterCallbacks();

    expect(res.status).toBe(200);
    expect(h.processMessage.mock.calls[0][5]).toBeUndefined();
    expect(h.handleStatusUpdate).toHaveBeenCalledTimes(1);
    expect(h.confirmAccepted).toHaveBeenCalledTimes(1);
    expect(keysOf(h.confirmAccepted)).toHaveLength(2);
  });

  it('settles a failing message failed and still processes the next', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    h.processMessage.mockRejectedValueOnce(new Error('boom'));
    const payload = deliveryPayload([
      textMessage('wamid.ABC'),
      textMessage('wamid.NEXT'),
    ]);
    const { POST } = await import('./route');
    await POST(post(payload, sign(JSON.stringify(payload))));
    // One record call for the whole POST.
    expect(h.inbox.calls.map((c) => c.name)).toEqual(['record']);
    await runAfterCallbacks();

    expect(h.processMessage).toHaveBeenCalledTimes(2);
    expect(keysOf(h.releaseAccepted)).toEqual([MSG_KEY]);
    expect(h.inbox.rows.map((r) => r.state)).toEqual([
      'done',
      'waiting',
      'done',
    ]);
  });

  it('leaves the claims of a number whose processing threw unconfirmed', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    h.processMessage.mockRejectedValueOnce(new Error('boom'));
    const payload = deliveryPayload([textMessage('wamid.ABC')]);
    const { POST } = await import('./route');
    await POST(post(payload, sign(JSON.stringify(payload))));
    await runAfterCallbacks();

    expect(h.confirmAccepted).toHaveBeenCalledWith(expect.anything(), []);
  });

  it('answers 200 and processes nothing over the IP limit', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    h.screenWebhook.mockImplementation(screenAs(() => 'ip_limited'));
    const payload = deliveryPayload([textMessage('wamid.ABC')]);
    const { POST } = await import('./route');
    const res = await POST(post(payload, sign(JSON.stringify(payload))));
    expect(res.status).toBe(200);
    await runAfterCallbacks();

    expect(h.processMessage).not.toHaveBeenCalled();
    expect(h.handleStatusUpdate).not.toHaveBeenCalled();
    expect(h.recordMetaMessageCosts).not.toHaveBeenCalled();
  });

  it('screens nothing for a callback that failed verification', async () => {
    const payload = messagePayload();
    const { POST } = await import('./route');
    const res = await POST(post(payload, 'sha256=deadbeef'));
    expect(res.status).toBe(401);
    expect(h.screenWebhook).not.toHaveBeenCalled();
  });
});

describe('POST — deal-room group traffic', () => {
  const GROUP = 'Y2FwaV9ncm91cDoxNzA1NTU1MDEzOToxMjAzNjM0MDQ2OTQyMzM4MjAZD';
  const NUMBER = CONFIG.phone_number_id;

  function groupMessage(id: string, from = '15559990000') {
    return {
      id,
      from,
      group_id: GROUP,
      timestamp: '1712995245',
      type: 'text',
      text: { body: `group ${id}` },
    };
  }

  /** One `messages` change for the number carrying the given parts. */
  function messagesBody(value: Record<string, unknown>) {
    const payload = messagePayload();
    const v = payload.entry[0].changes[0].value as Record<string, unknown>;
    Object.assign(v, value);
    return payload;
  }

  const lifecycleChange = {
    field: 'group_lifecycle_update',
    value: {
      messaging_product: 'whatsapp',
      metadata: { phone_number_id: NUMBER },
      groups: [
        {
          timestamp: '1712995245',
          group_id: GROUP,
          type: 'group_create',
          request_id: 'req-1',
          invite_link: 'https://chat.whatsapp.com/AAA',
        },
      ],
    },
  };
  const lifecycleBody = {
    object: 'whatsapp_business_account',
    entry: [{ id: CONFIG.waba_id, changes: [lifecycleChange] }],
  };

  const groupCalls = () =>
    h.handleGroupWebhook.mock.calls.map(
      (c) =>
        c[0] as {
          accountId: string;
          phoneNumberId: string;
          accessToken: string;
          value: Record<string, unknown[]>;
        }
    );

  it('never hands a group message to the 1:1 pipeline', async () => {
    const payload = messagesBody({ messages: [groupMessage('wamid.G1')] });
    const { POST } = await import('./route');
    const res = await POST(post(payload, sign(JSON.stringify(payload))));
    expect(res.status).toBe(200);
    await runAfterCallbacks();

    expect(h.processMessage).not.toHaveBeenCalled();
    expect(groupCalls()).toHaveLength(1);
    expect(groupCalls()[0].value.messages).toEqual([groupMessage('wamid.G1')]);
    expect(h.screenWebhook.mock.calls[0][1].events).toEqual([
      {
        key: `msg:${NUMBER}:wamid.G1`,
        senderKey: `${h.state.metaConfigs[0].id}:15559990000`,
        kind: 'message',
      },
    ]);
  });

  it('costs group receipts per member, apart from the 1:1 ledger feed', async () => {
    const groupReceipt = {
      id: 'wamid.GS',
      status: 'delivered',
      recipient_type: 'group',
      recipient_id: GROUP,
      recipient_participant_id: '971501111111',
    };
    const payload = messagesBody({ statuses: [groupReceipt] });
    const { POST } = await import('./route');
    const res = await POST(post(payload, sign(JSON.stringify(payload))));
    expect(res.status).toBe(200);
    await runAfterCallbacks();

    expect(h.recordGroupMessageCosts).toHaveBeenCalledTimes(1);
    expect(h.recordGroupMessageCosts.mock.calls[0][1]).toEqual({
      accountId: 'acc-1',
      phoneNumberId: NUMBER,
      statuses: [groupReceipt],
    });
    expect(h.recordMetaMessageCosts).not.toHaveBeenCalled();
  });

  it("hands a groups[] lifecycle change over with the number's decrypted token", async () => {
    h.state.metaConfigs = [{ ...CONFIG, access_token: 'enc:meta-token' }];
    const { POST } = await import('./route');
    const res = await POST(
      post(lifecycleBody, sign(JSON.stringify(lifecycleBody)))
    );
    // A group-only body is a webhook payload, routed by its number.
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'received' });
    await runAfterCallbacks();

    expect(h.handleGroupWebhook).toHaveBeenCalledTimes(1);
    expect(h.handleGroupWebhook.mock.calls[0][0].pauses).toHaveLength(3);
    expect(h.handleGroupWebhook.mock.calls[0][0]).toMatchObject({
      accountId: 'acc-1',
      phoneNumberId: NUMBER,
      accessToken: 'meta-token',
      value: lifecycleChange.value,
    });
    expect(h.processMessage).not.toHaveBeenCalled();
    expect(h.handleStatusUpdate).not.toHaveBeenCalled();
  });

  it('records a group receipt neither as a 1:1 status nor in the cost ledger', async () => {
    const receipt = {
      id: 'wamid.GOUT',
      status: 'delivered',
      timestamp: '1712995245',
      recipient_id: GROUP,
      recipient_type: 'group',
      recipient_participant_id: '15559990000',
      pricing: { billable: true, pricing_model: 'PMP', category: 'utility' },
    };
    const payload = messagesBody({ messages: [], statuses: [receipt] });
    const { POST } = await import('./route');
    await POST(post(payload, sign(JSON.stringify(payload))));
    await runAfterCallbacks();

    expect(h.handleStatusUpdate).not.toHaveBeenCalled();
    expect(h.recordMetaMessageCosts).not.toHaveBeenCalled();
    expect(groupCalls()[0].value.statuses).toEqual([receipt]);
  });

  it('answers 401 to a group-only body with a bad signature, running nothing', async () => {
    const { POST } = await import('./route');
    const res = await POST(
      post(lifecycleBody, sign(JSON.stringify(lifecycleBody), 'wrong-secret'))
    );
    expect(res.status).toBe(401);
    await runAfterCallbacks();
    expect(h.screenWebhook).not.toHaveBeenCalled();
    expect(h.handleGroupWebhook).not.toHaveBeenCalled();
  });

  it('still runs the 1:1 message beside them, and confirms both claims after', async () => {
    const payload = messagesBody({
      messages: [messagePayload().entry[0].changes[0].value.messages[0]],
    });
    const v = payload.entry[0].changes[0].value as { messages: unknown[] };
    v.messages.push(groupMessage('wamid.G1'));
    (payload.entry[0].changes as unknown[]).push(lifecycleChange);
    const { POST } = await import('./route');
    const res = await POST(post(payload, sign(JSON.stringify(payload))));
    expect(res.status).toBe(200);
    await runAfterCallbacks();

    expect(h.processMessage).toHaveBeenCalledTimes(1);
    expect(h.processMessage.mock.calls[0][0]).toMatchObject({
      id: 'wamid.ABC',
      text: 'hello',
    });
    expect(h.processMessage.mock.calls[0][3]).toMatchObject({
      provider: 'meta',
      accountId: 'acc-1',
      phoneNumberId: NUMBER,
    });
    // The messages change's group part, then the lifecycle change.
    expect(groupCalls().map((c) => c.value.messages)).toEqual([
      [groupMessage('wamid.G1')],
      [],
    ]);
    expect(groupCalls()[1].value.groups).toEqual(lifecycleChange.value.groups);

    expect(keysOf(h.confirmAccepted)).toEqual([
      `msg:${NUMBER}:wamid.ABC`,
      `msg:${NUMBER}:wamid.G1`,
    ]);
    const confirmedAt = h.confirmAccepted.mock.invocationCallOrder[1];
    expect(h.handleGroupWebhook.mock.invocationCallOrder[1]).toBeLessThan(
      confirmedAt
    );
  });

  it('skips a duplicate group message and keeps a rate-limited one', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    h.screenWebhook.mockImplementation(
      screenAs((key) =>
        key.endsWith('wamid.G1')
          ? 'duplicate'
          : key.endsWith('wamid.G2')
            ? 'rate_limited'
            : 'accept'
      )
    );
    const payload = messagesBody({
      messages: [
        groupMessage('wamid.G1'),
        groupMessage('wamid.G2'),
        groupMessage('wamid.G3'),
      ],
    });
    const { POST } = await import('./route');
    await POST(post(payload, sign(JSON.stringify(payload))));
    await runAfterCallbacks();

    expect(groupCalls()[0].value.messages).toEqual([
      groupMessage('wamid.G2'),
      groupMessage('wamid.G3'),
    ]);
    const [, decisions] = h.confirmAccepted.mock.calls[0];
    expect(
      decisions
        .filter((d: { outcome: string }) => d.outcome === 'accept')
        .map((d: { key: string }) => d.key)
    ).toEqual([`msg:${NUMBER}:wamid.G3`]);
  });

  it('hands nothing over in a request over the IP limit', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    h.screenWebhook.mockImplementation(screenAs(() => 'ip_limited'));
    const payload = messagesBody({ messages: [groupMessage('wamid.G1')] });
    (payload.entry[0].changes as unknown[]).push(lifecycleChange);
    const { POST } = await import('./route');
    const res = await POST(post(payload, sign(JSON.stringify(payload))));
    expect(res.status).toBe(200);
    await runAfterCallbacks();
    expect(h.handleGroupWebhook).not.toHaveBeenCalled();
  });
});

describe('POST — Meta number health (migration 188, watch-only)', () => {
  const HEALTH_RPCS = [
    'meta_health_event_record',
    'meta_template_health_set',
    'meta_number_state_set',
  ];
  const rpcNames = () => h.rpc.mock.calls.map((c) => c[0] as string);
  const rpcArgs = (fn: string) =>
    h.rpc.mock.calls.filter((c) => c[0] === fn).map((c) => c[1]);

  function qualityPayload() {
    return {
      object: 'whatsapp_business_account',
      entry: [
        {
          id: CONFIG.waba_id,
          time: 1762740000,
          changes: [
            {
              field: 'phone_number_quality_update',
              value: {
                display_phone_number: '15550001111',
                event: 'FLAGGED',
                current_limit: 'TIER_1K',
              },
            },
          ],
        },
      ],
    };
  }

  function templatePayload() {
    return {
      object: 'whatsapp_business_account',
      entry: [
        {
          id: CONFIG.waba_id,
          changes: [
            {
              field: 'message_template_status_update',
              value: {
                event: 'APPROVED',
                message_template_name: 'order_update',
                message_template_language: 'en',
              },
            },
          ],
        },
      ],
    };
  }

  it('records a signed phone_number_quality_update and sets the number state', async () => {
    const payload = qualityPayload();
    const { POST } = await import('./route');
    const res = await POST(post(payload, sign(JSON.stringify(payload))));
    // Exactly what the route answered before 188.
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ignored' });
    await runAfterCallbacks();

    expect(rpcArgs('meta_health_event_record')).toEqual([
      expect.objectContaining({
        p_account: 'acc-1',
        p_config: 'cfg-meta',
        p_kind: 'phone_number_quality_update',
      }),
    ]);
    expect(rpcArgs('meta_number_state_set')).toEqual([
      expect.objectContaining({
        p_config: 'cfg-meta',
        p_expected_updated_at: null,
        p_messaging_limit_tier: 'TIER_1K',
        p_account_status: 'FLAGGED',
        p_assessed_state: 'MARKETING_PAUSED',
      }),
    ]);
    expect(rpcNames()).not.toContain('meta_template_health_set');
    expect(h.handleTemplateWebhookChange).not.toHaveBeenCalled();
    // NORMAL (no row) -> MARKETING_PAUSED is worse: owners and admins hear.
    expect(alert.ring).toHaveBeenCalledTimes(1);
    expect(alert.ring).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        accountId: 'acc-1',
        configId: 'cfg-meta',
        previous: null,
        next: 'MARKETING_PAUSED',
      })
    );
  });

  it('retries the number state on a lost compare-and-set, against the re-read row', async () => {
    let sets = 0;
    h.rpc.mockImplementation(async (fn: string) => {
      if (fn !== 'meta_number_state_set') return { data: true, error: null };
      sets += 1;
      if (sets === 1) {
        // Another writer won: the next read sees its row.
        h.state.numberState = {
          quality_rating: null,
          messaging_limit_tier: 'TIER_250',
          account_status: null,
          assessed_state: 'NORMAL',
          reasons: ['NO_SIGNAL'],
          updated_at: '2026-11-10T00:00:00Z',
        };
        return { data: null, error: null };
      }
      return { data: '2026-11-10T00:00:01Z', error: null };
    });
    const payload = qualityPayload();
    const { POST } = await import('./route');
    await POST(post(payload, sign(JSON.stringify(payload))));
    await runAfterCallbacks();

    const sets2 = rpcArgs('meta_number_state_set');
    expect(sets2).toHaveLength(2);
    expect(sets2[1]).toMatchObject({
      p_expected_updated_at: '2026-11-10T00:00:00Z',
    });
  });

  it('records nothing for a bad signature and answers exactly as before', async () => {
    const payload = qualityPayload();
    const { POST } = await import('./route');
    const res = await POST(post(payload, sign('{}', 'wrong')));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ignored' });
    await runAfterCallbacks();
    expect(h.rpc).not.toHaveBeenCalled();
  });

  it('skips the state and template writes for a redelivered event', async () => {
    h.rpc.mockResolvedValue({ data: false, error: null });
    for (const payload of [qualityPayload(), templatePayload()]) {
      const { POST } = await import('./route');
      await POST(post(payload, sign(JSON.stringify(payload))));
      await runAfterCallbacks();
    }
    expect(rpcNames()).toEqual([
      'meta_health_event_record',
      'meta_health_event_record',
    ]);
    expect(alert.ring).not.toHaveBeenCalled();
  });

  it('leaves the response and the template work alone when a health RPC fails', async () => {
    h.rpc.mockResolvedValue({
      data: null,
      error: { code: 'XX000', message: 'boom' },
    });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const payload = templatePayload();
    const { POST } = await import('./route');
    const res = await POST(post(payload, sign(JSON.stringify(payload))));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'received' });
    await expect(runAfterCallbacks()).resolves.toBeUndefined();
    expect(h.handleTemplateWebhookChange).toHaveBeenCalledTimes(1);
    expect(rpcNames()).toEqual(['meta_health_event_record']);
    // A code, never Meta's text.
    const logged = errors.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(logged).toContain('XX000');
    expect(logged).not.toContain('order_update');
  });

  it('still does the template work for a template callback, and records it too', async () => {
    const payload = templatePayload();
    const { POST } = await import('./route');
    const res = await POST(post(payload, sign(JSON.stringify(payload))));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'received' });
    await runAfterCallbacks();

    expect(h.handleTemplateWebhookChange).toHaveBeenCalledTimes(1);
    expect(h.handleTemplateWebhookChange.mock.calls[0][2]).toBe('acc-1');
    expect(rpcArgs('meta_health_event_record')).toEqual([
      expect.objectContaining({ p_kind: 'message_template_status_update' }),
    ]);
    expect(rpcArgs('meta_template_health_set')).toEqual([
      expect.objectContaining({
        p_account: 'acc-1',
        p_template_name: 'order_update',
        p_language: 'en',
        p_status: 'APPROVED',
      }),
    ]);
    expect(rpcNames()).not.toContain('meta_number_state_set');
  });

  it('never calls a 188 RPC for a messages-only callback', async () => {
    const payload = messagePayload();
    const { POST } = await import('./route');
    const res = await POST(post(payload, sign(JSON.stringify(payload))));
    expect(res.status).toBe(200);
    await runAfterCallbacks();
    expect(h.processMessage).toHaveBeenCalled();
    expect(rpcNames().filter((n) => HEALTH_RPCS.includes(n))).toEqual([]);
  });
});

describe('work done for a caller nobody has verified (S02-02-1)', () => {
  const naming = (ids: string[]) => ({
    entry: [
      {
        changes: ids.map((id) => ({
          value: { metadata: { phone_number_id: id } },
        })),
      },
    ],
  });
  const many = (n: number) => Array.from({ length: n }, (_, i) => `u${i}`);
  const warned = () => vi.spyOn(console, 'warn').mockImplementation(() => {});

  let POST: typeof import('./route').POST;
  beforeEach(async () => {
    ({ POST } = await import('./route'));
    lookups.n = 0;
  });

  it.each([
    ['no signature', null],
    ['a wrong signature', sign('something else')],
  ])('50,000 distinct ids with %s: few lookups, at once', async (_, sig) => {
    const warn = warned();
    const payload = naming(many(50_000));
    // Best of three: the wall clock includes other workers' load, and the
    // quadratic code took over 20 s.
    let best = Infinity;
    for (let i = 0; i < 3 && best >= 300; i++) {
      lookups.n = 0;
      warn.mockClear();
      const request = post(payload, sig);
      const started = performance.now();
      const res = await POST(request);
      best = Math.min(best, performance.now() - started);
      expect(res.status).toBe(200);
      expect(lookups.n).toBeLessThanOrEqual(20);
      expect(warn.mock.calls.length).toBeLessThanOrEqual(1);
    }
    expect(best).toBeLessThan(300);
    warn.mockRestore();
  });

  it('20 unknown ids: a lookup each, and one log line', async () => {
    const warn = warned();
    const res = await POST(post(naming(many(20)), null));
    expect(res.status).toBe(200);
    expect(lookups.n).toBe(20);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('a body over the cap is 413, and nothing is looked up', async () => {
    const res = await POST(post({ pad: 'x'.repeat(3 * 1024 * 1024) }, null));
    expect(res.status).toBe(413);
    expect(lookups.n).toBe(0);
  });

  it('a SIGNED batch of more numbers than that keeps its messages', async () => {
    const warn = warned();
    const payload = {
      entry: [...naming(many(150)).entry, ...messagePayload().entry],
    };
    const res = await POST(post(payload, sign(JSON.stringify(payload))));
    expect(res.status).toBe(200);
    const { events } = h.screenWebhook.mock.calls[0][1] as ScreenInputArg;
    expect(events.map((e) => e.key)).toEqual(['msg:109876543210:wamid.ABC']);
    expect(lookups.n).toBe(0);
    warn.mockRestore();
  });

  it('a verified callback of over 2,000 events is 413 before any claim', async () => {
    const warn = warned();
    const payload = messagePayload();
    const value = payload.entry[0].changes[0].value;
    value.messages = Array.from({ length: 2001 }, (_, i) => ({
      ...value.messages[0],
      id: `wamid.${i}`,
    }));
    const res = await POST(post(payload, sign(JSON.stringify(payload))));
    expect(res.status).toBe(413);
    expect(h.screenWebhook).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});
