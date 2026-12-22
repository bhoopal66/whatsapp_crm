import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  gatewayErrorFields,
  maySendFromPersonal,
  recordConversationNumber,
  isAcceptableMediaUrl,
  sendMessageToConversation,
  SendMessageError,
  validateSendMessageParams,
  type SendMessageParams,
} from './send-message';
import { WhapiError } from './whapi-api';

// A db that explodes if touched — these tests cover the param
// validation that MUST short-circuit before any query runs.
function noDb(): SupabaseClient {
  return {
    from() {
      throw new Error('db should not be queried for invalid params');
    },
  } as unknown as SupabaseClient;
}

async function expectSendError(
  params: SendMessageParams,
  status: number,
  messageMatch?: RegExp
) {
  await expect(
    sendMessageToConversation(noDb(), 'acct-1', params)
  ).rejects.toBeInstanceOf(SendMessageError);
  await sendMessageToConversation(noDb(), 'acct-1', params).catch(
    (e: SendMessageError) => {
      expect(e.status).toBe(status);
      if (messageMatch) expect(e.message).toMatch(messageMatch);
    }
  );
}

describe('sendMessageToConversation — param validation (pre-DB)', () => {
  const base = { conversationId: 'cv-1' };

  it('requires conversation_id and message_type', async () => {
    await expectSendError({ conversationId: '', messageType: 'text' }, 400);
    await expectSendError({ conversationId: 'cv-1', messageType: '' }, 400);
  });

  it('rejects an unsupported message_type', async () => {
    await expectSendError(
      { ...base, messageType: 'carrier-pigeon' },
      400,
      /Unsupported message_type/
    );
  });

  it('requires content_text for text messages', async () => {
    await expectSendError(
      { ...base, messageType: 'text' },
      400,
      /content_text is required/
    );
  });

  it('requires template_name for template messages', async () => {
    await expectSendError(
      { ...base, messageType: 'template' },
      400,
      /template_name is required/
    );
  });

  it('requires media_url for media kinds', async () => {
    for (const kind of ['image', 'video', 'document', 'audio']) {
      await expectSendError(
        { ...base, messageType: kind },
        400,
        /media_url is required/
      );
    }
  });

  it('rejects an over-long media caption (non-audio)', async () => {
    await expectSendError(
      {
        ...base,
        messageType: 'image',
        mediaUrl: 'https://x/y.jpg',
        contentText: 'a'.repeat(1025),
      },
      400,
      /1024-character limit/
    );
  });

  it('requires a valid interactive payload for interactive messages', async () => {
    // Missing payload entirely.
    await expectSendError(
      { ...base, messageType: 'interactive' },
      400,
      /payload is required/
    );
    // Too many buttons.
    await expectSendError(
      {
        ...base,
        messageType: 'interactive',
        interactivePayload: {
          kind: 'buttons',
          body: 'Pick one',
          buttons: [
            { id: 'a', title: 'A' },
            { id: 'b', title: 'B' },
            { id: 'c', title: 'C' },
            { id: 'd', title: 'D' },
          ],
        },
      },
      400,
      /at most 3 buttons/
    );
    // Over-long button title.
    await expectSendError(
      {
        ...base,
        messageType: 'interactive',
        interactivePayload: {
          kind: 'buttons',
          body: 'Pick one',
          buttons: [{ id: 'a', title: 'x'.repeat(21) }],
        },
      },
      400,
      /20-character limit/
    );
  });

  it('allows a long "caption" on audio (audio carries none) — so it reaches the DB', async () => {
    // Audio is exempt from the caption cap, so validation passes and we
    // proceed to the conversation lookup — proven by the stub throwing.
    const spy = vi.fn(() => {
      throw new Error('reached DB');
    });
    const db = { from: spy } as unknown as SupabaseClient;
    await expect(
      sendMessageToConversation(db, 'acct-1', {
        ...base,
        messageType: 'audio',
        mediaUrl: 'https://x/y.ogg',
        contentText: 'a'.repeat(2000),
      })
    ).rejects.toThrow('reached DB');
    expect(spy).toHaveBeenCalledWith('conversations');
  });
});

describe('SendMessageError', () => {
  it('carries a machine code and an HTTP status', () => {
    const e = new SendMessageError('whatsapp_error', 'boom', 502);
    expect(e.code).toBe('whatsapp_error');
    expect(e.status).toBe(502);
    expect(e).toBeInstanceOf(Error);
  });

  it('is definite by default only for a 4xx, which comes before the gateway', () => {
    expect(new SendMessageError('bad_request', 'nope', 400).definite).toBe(
      true
    );
    expect(new SendMessageError('not_found', 'nope', 404).definite).toBe(true);
    expect(new SendMessageError('boom', 'boom', 500).definite).toBe(false);
    expect(new SendMessageError('whatsapp_error', 'boom', 502).definite).toBe(
      false
    );
    expect(
      new SendMessageError('whatsapp_error', 'refused', 502, true).definite
    ).toBe(true);
  });
});

// ============================================================
// Full send path — what actually lands in `messages` (issue #483).
// ============================================================

const sendTemplateMessage = vi.fn(async () => ({ messageId: 'wamid.1' }));
const sendTextMessage = vi.fn(async () => ({ messageId: 'wamid.text' }));
const getChannelInfo = vi.fn();

// Stub only the senders — the module also exports INTERACTIVE_LIMITS,
// which `interactive.ts` needs for the payload validation covered above.
const coldPitch = vi.hoisted(() => vi.fn(async () => null as number | null));
vi.mock('@/lib/team-activity/jev-pitch', () => ({
  coldPitchProbability: coldPitch,
}));

vi.mock('@/lib/whatsapp/whapi-api', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  sendTextMessage: (...args: unknown[]) =>
    (sendTextMessage as unknown as (...a: unknown[]) => unknown)(...args),
  getChannelInfo: (...args: unknown[]) => getChannelInfo(...args),
  sendTemplateMessage: (...args: unknown[]) =>
    (sendTemplateMessage as unknown as (...a: unknown[]) => unknown)(...args),
  sendMediaMessage: vi.fn(async () => ({ messageId: 'wamid.media' })),
  sendInteractiveButtons: vi.fn(async () => ({ messageId: 'wamid.btn' })),
  sendInteractiveList: vi.fn(async () => ({ messageId: 'wamid.list' })),
}));

// The other two gateways' text senders, for the new-chat limit tests
// on an OpenWA and a Meta number (migration 145).
const openwaSendText = vi.fn(async () => ({ messageId: 'owa.text' }));
const metaSendText = vi.fn(async () => ({ messageId: 'wamid.meta' }));
vi.mock('@/lib/whatsapp/openwa-api', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  sendTextMessage: (...args: unknown[]) =>
    (openwaSendText as unknown as (...a: unknown[]) => unknown)(...args),
}));
vi.mock('@/lib/whatsapp/meta-api', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  sendTextMessage: (...args: unknown[]) =>
    (metaSendText as unknown as (...a: unknown[]) => unknown)(...args),
}));

vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: (v: string) => v,
  encrypt: (v: string) => v,
  isLegacyFormat: () => false,
}));

// Every service-role write, recorded: the best-effort "pause active
// flow run" write, and a coordinator's last-message summary (133).
interface AdminWrite {
  table: string;
  row: Record<string, unknown>;
  filters: [string, unknown][];
}
const adminWrites = vi.hoisted(() => [] as AdminWrite[]);
// Every service-role insert, and the error the next ones answer (323).
const adminInserts = vi.hoisted(() => ({
  rows: [] as { table: string; row: Record<string, unknown> }[],
  error: null as { code: string } | null,
}));
// The automatic senders' daily-number check (migration 204); allows by
// default, so only the tests that say otherwise see a refusal.
const autoCheck = vi.hoisted(() =>
  vi.fn<(...args: unknown[]) => Promise<{ blocked: boolean; limit?: number }>>(
    async () => ({ blocked: false })
  )
);
vi.mock('@/lib/team-activity/auto-guard', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/team-activity/auto-guard')>()),
  checkAutoStartAllowed: (...args: unknown[]) => autoCheck(...args),
}));
const recheckNumber = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('@/lib/whatsapp/channel-health', () => ({ recheckNumber }));
const adminRpc = vi.hoisted(() => vi.fn());
vi.mock('@/lib/flows/admin-client', () => ({
  supabaseAdmin: () => ({
    rpc: async (...args: unknown[]) => {
      return (await adminRpc(...args)) ?? { data: true, error: null };
    },
    from: (table: string) => ({
      insert: (row: Record<string, unknown>) => {
        adminInserts.rows.push({ table, row });
        const answer = adminInserts.error
          ? { data: null, error: adminInserts.error }
          : { data: { id: 'msg-server' }, error: null };
        return { select: () => ({ single: async () => answer }) };
      },
      update: (row: Record<string, unknown>) => {
        const write: AdminWrite = { table, row, filters: [] };
        adminWrites.push(write);
        const chain = {
          eq: (column: string, value: unknown) => {
            write.filters.push([column, value]);
            return chain;
          },
          is: (column: string, value: unknown) => {
            write.filters.push([column, value]);
            return chain;
          },
          // The adopted echo row (OpenWA 23505 race) is read back.
          select: () => chain,
          single: async () => ({
            data: { id: 'msg-adopted', ...write.row },
            error: null,
          }),
          then: (resolve: (r: { error: null }) => unknown) =>
            resolve({ error: null }),
        };
        return chain;
      },
    }),
  }),
}));

/**
 * A database before migration 323: it has no `message_send_allowed`, so
 * the person's own session still records the send. And one whose phones do
 * not share new chats (466).
 */
function without323<R>(
  rpc: (...args: never[]) => R
): (fn: string, args?: unknown) => unknown {
  return (fn, args) =>
    fn === 'message_send_allowed'
      ? Promise.resolve({ data: null, error: { code: 'PGRST202' } })
      : fn === 'wa_number_load'
        ? Promise.resolve({ data: { on: false, numbers: [] }, error: null })
        : (rpc as (...a: unknown[]) => R)(fn, args);
}

interface CapturedWrites {
  message?: Record<string, unknown>;
  conversation?: Record<string, unknown>;
}

/**
 * Supabase fake covering the tables the send path touches. Each table
 * gets a builder that is both chainable and awaitable, so the same
 * object serves `.single()` lookups and the bare `select().eq().eq()`
 * the template resolver uses.
 */
function sendPathDb(
  templateRows: unknown[],
  captured: CapturedWrites,
  options: {
    /** Extra conversation columns (owner, numbers). */
    conversation?: Record<string, unknown>;
    /** Rows the RLS client's conversations UPDATE … select('id') returns. */
    conversationUpdateRows?: unknown[];
    /** The provider of the account's one number (default whapi). */
    provider?: 'whapi' | 'meta' | 'openwa';
    /** The account's numbers, when one is not enough. */
    numbers?: Record<string, unknown>[];
    /** The customer's last message (default: they never wrote). */
    lastInbound?: Record<string, unknown>;
  } = {}
): SupabaseClient {
  const conversation = {
    id: 'cv-1',
    contact: { id: 'ct-1', phone: '+15551234567' },
    ...options.conversation,
  };
  // Channel rows as `channels.ts` reads them (migration 046). The
  // encryption mock above is identity, so `access_token` is plaintext.
  const channelRows = (options.numbers ?? [{}]).map((number) => ({
    id: 'cfg-1',
    account_id: 'acct-1',
    provider: options.provider ?? 'whapi',
    label: 'Support',
    phone_number_id: 'pn-1',
    waba_id: null,
    access_token: 'token',
    app_secret: null,
    is_primary: true,
    mirror_inbound_media: true,
    status: 'connected',
    ...number,
  }));

  return {
    from(table: string) {
      let sentOnly = false;
      const builder: Record<string, unknown> = {
        select: () => builder,
        eq: () => builder,
        insert: (row: Record<string, unknown>) => {
          if (table === 'messages') captured.message = row;
          return builder;
        },
        update: (row: Record<string, unknown>) => {
          // The send core writes the conversation twice: the last-message
          // summary, then (for a thread with no number yet) the number
          // stamp. Merge so a test sees everything that was written.
          if (table === 'conversations') {
            captured.conversation = { ...captured.conversation, ...row };
          }
          return builder;
        },
        is: () => builder,
        // `channels.ts` terminates its whatsapp_config read on .order();
        // every other table keeps chaining.
        order: () => {
          if (table === 'whatsapp_config') {
            return Promise.resolve({ data: channelRows, error: null });
          }
          return builder;
        },
        limit: () => builder,
        // messages: the read of the last one that went out, which is none.
        neq: () => {
          sentOnly = true;
          return builder;
        },
        not: () => builder,
        // whatsapp_routes: no explicit route, so the primary is used.
        // messages: no inbound history on this thread, unless given.
        maybeSingle: async () => ({
          data:
            table === 'messages' && !sentOnly
              ? (options.lastInbound ?? null)
              : null,
          error: null,
        }),
        single: async () => {
          if (table === 'conversations') {
            return { data: conversation, error: null };
          }
          if (table === 'messages') {
            return { data: { id: 'msg-1' }, error: null };
          }
          return { data: null, error: null };
        },
        // Bare-await result — only message_templates is read this way.
        then: (resolve: (r: { data: unknown[]; error: null }) => unknown) =>
          resolve({
            data:
              table === 'message_templates'
                ? templateRows
                : table === 'conversations'
                  ? (options.conversationUpdateRows ?? [])
                  : [],
            error: null,
          }),
      };
      return builder;
    },
  } as unknown as SupabaseClient;
}

const TEMPLATE_ROW = {
  id: 'tpl-1',
  user_id: 'u-1',
  name: 'order_update',
  category: 'Utility',
  language: 'en',
  body_text: 'Your order {{1}} ships on {{2}}',
  created_at: '2026-01-01T00:00:00Z',
};

describe('sendMessageToConversation — template persistence (#483)', () => {
  it('stores the substituted body when the caller sends no text', async () => {
    const captured: CapturedWrites = {};
    const result = await sendMessageToConversation(
      sendPathDb([TEMPLATE_ROW], captured),
      'acct-1',
      {
        conversationId: 'cv-1',
        messageType: 'template',
        templateName: 'order_update',
        templateParams: ['A123', 'Friday'],
      }
    );

    expect(result.whatsappMessageId).toBe('wamid.1');
    // Was NULL before the fix — the Inbox rendered an empty bubble.
    expect(captured.message?.content_text).toBe(
      'Your order A123 ships on Friday'
    );
    expect(captured.message?.template_name).toBe('order_update');
    // …and the conversation-list preview reads the body, not '[template]'.
    expect(captured.conversation?.last_message_text).toBe(
      'Your order A123 ships on Friday'
    );
  });

  it('reads body values out of the structured params shape too', async () => {
    const captured: CapturedWrites = {};
    await sendMessageToConversation(
      sendPathDb([TEMPLATE_ROW], captured),
      'acct-1',
      {
        conversationId: 'cv-1',
        messageType: 'template',
        templateName: 'order_update',
        templateMessageParams: { body: ['B456', 'Monday'] },
      }
    );
    expect(captured.message?.content_text).toBe(
      'Your order B456 ships on Monday'
    );
  });

  it("records what is sent, never the caller's own text", async () => {
    const captured: CapturedWrites = {};
    await sendMessageToConversation(
      sendPathDb([TEMPLATE_ROW], captured),
      'acct-1',
      {
        conversationId: 'cv-1',
        messageType: 'template',
        templateName: 'order_update',
        templateParams: ['A123', 'Friday'],
        contentText: 'rendered by the composer',
      }
    );
    expect(captured.message?.content_text).toBe(
      'Your order A123 ships on Friday'
    );
  });

  it('hands the resolved local row to the sender, with its body params', async () => {
    sendTemplateMessage.mockClear();
    const captured: CapturedWrites = {};
    await sendMessageToConversation(
      sendPathDb([TEMPLATE_ROW], captured),
      'acct-1',
      {
        conversationId: 'cv-1',
        messageType: 'template',
        templateName: 'order_update',
        templateParams: ['A123', 'Friday'],
      }
    );

    // Under Meta this asserted the LANGUAGE CODE on the wire, because
    // the template lived on Meta's side and the code selected which
    // approved translation to render. Whapi has no template registry:
    // the row itself is the message, so what matters is that the
    // resolver's chosen row — and the values to substitute into it —
    // reach the sender.
    const args = (
      sendTemplateMessage.mock.calls[0] as unknown as [
        { template: { language: string }; bodyParams: string[] },
      ]
    )[0];
    expect(args.template.language).toBe('en');
    expect(args.bodyParams).toEqual(['A123', 'Friday']);
  });

  it('refuses the send when the account has no local template row', async () => {
    sendTemplateMessage.mockClear();
    const captured: CapturedWrites = {};

    // Meta could still deliver a template we had no local copy of — the
    // row was only needed to render the text we persisted. Whapi cannot:
    // with nothing to render there is no message, so this is now a hard
    // failure instead of a send with a null content_text.
    await expect(
      sendMessageToConversation(sendPathDb([], captured), 'acct-1', {
        conversationId: 'cv-1',
        messageType: 'template',
        templateName: 'never_saved',
        templateParams: ['A123'],
      })
    ).rejects.toMatchObject({ code: 'template_not_found' });

    expect(sendTemplateMessage).not.toHaveBeenCalled();
    expect(captured.message).toBeUndefined();
  });
});

describe('sendMessageToConversation — provider pin', () => {
  // The fixture account has only a Whapi channel connected.
  it('falls back to the connected number when the pin is a preference', async () => {
    const captured: CapturedWrites = {};
    await sendMessageToConversation(sendPathDb([], captured), 'acct-1', {
      conversationId: 'cv-1',
      messageType: 'text',
      contentText: 'hi',
      provider: 'meta',
    });
    expect(captured.message?.provider).toBe('whapi');
  });

  it('refuses rather than falls back when the pin is required', async () => {
    // Compass status notifications: never silently move to another number.
    const captured: CapturedWrites = {};
    await expect(
      sendMessageToConversation(sendPathDb([], captured), 'acct-1', {
        conversationId: 'cv-1',
        messageType: 'text',
        contentText: 'hi',
        provider: 'meta',
        requireProvider: true,
      })
    ).rejects.toMatchObject({ code: 'meta_not_connected', status: 409 });
    expect(captured.message).toBeUndefined();
  });

  it('names OpenWA, not Meta, when a required OpenWA number is missing', async () => {
    const captured: CapturedWrites = {};
    await expect(
      sendMessageToConversation(sendPathDb([], captured), 'acct-1', {
        conversationId: 'cv-1',
        messageType: 'text',
        contentText: 'hi',
        provider: 'openwa',
        requireProvider: true,
      })
    ).rejects.toMatchObject({
      code: 'openwa_not_connected',
      message: 'No OpenWA channel is connected on this account.',
    });
  });

  it('never writes conversation ownership', async () => {
    const captured: CapturedWrites = {};
    await sendMessageToConversation(sendPathDb([], captured), 'acct-1', {
      conversationId: 'cv-1',
      messageType: 'text',
      contentText: 'status update',
      provider: 'whapi',
      requireProvider: true,
      pauseActiveFlows: false,
    });
    expect(captured.conversation).toBeDefined();
    expect(captured.conversation).not.toHaveProperty('assigned_agent_id');
    expect(captured.conversation).not.toHaveProperty('user_id');
    expect(captured.message?.sender_id).toBeNull();
  });
});

describe('sendMessageToConversation — personal chats (migration 191)', () => {
  it('refuses a personal chat with no sender, before any gateway call', async () => {
    const captured: CapturedWrites = {};
    sendTextMessage.mockClear();
    await expect(
      sendMessageToConversation(
        sendPathDb([], captured, {
          conversation: { personal_owner_id: 'owner-1' },
        }),
        'acct-1',
        { conversationId: 'cv-1', messageType: 'text', contentText: 'hi' }
      )
    ).rejects.toMatchObject({ code: 'personal_chat', status: 409 });
    expect(sendTextMessage).not.toHaveBeenCalled();
    expect(captured.message).toBeUndefined();
  });
});

describe('sendMessageToConversation — gateway refusal wording', () => {
  // A Whapi 401/403 on a send is ambiguous: a phone logged out of
  // WhatsApp answers it with a perfectly valid token. The send path
  // probes the number and says which it is (production, 29 Sep: every
  // agent was told the token was revoked while the phone showed a QR).
  async function failWith(probe: () => Promise<unknown>) {
    sendTextMessage.mockImplementationOnce(async () => {
      throw new WhapiError('Unauthorized', 401, 401, 'channel not authorized');
    });
    getChannelInfo.mockReset();
    getChannelInfo.mockImplementationOnce(probe);
    const captured: CapturedWrites = {};
    const error = await sendMessageToConversation(
      sendPathDb([], captured),
      'acct-1',
      { conversationId: 'cv-1', messageType: 'text', contentText: 'hi' }
    ).then(
      () => null,
      (e: unknown) => e
    );
    expect(captured.message).toBeUndefined();
    return error as SendMessageError;
  }

  it('says the phone is logged out when the probe reports a QR', async () => {
    const error = await failWith(async () => ({
      status: 'QR',
      authorized: false,
      phone: null,
    }));
    // The contract callers map is unchanged: whatsapp_error / 502.
    expect(error).toBeInstanceOf(SendMessageError);
    expect(error.code).toBe('whatsapp_error');
    expect(error.status).toBe(502);
    // A refused 401 never went out, so the inbox may offer Retry.
    expect(error.definite).toBe(true);
    expect(error.message).toMatch(/logged out of WhatsApp/);
    expect(error.message).toMatch(/Do not re-save the token/);
    expect(getChannelInfo).toHaveBeenCalledWith(
      expect.objectContaining({ token: 'token', wakeup: false })
    );
  });

  it('says the token was revoked only when the probe is refused too', async () => {
    const error = await failWith(async () => {
      throw new WhapiError('Invalid token', 401);
    });
    expect(error.code).toBe('whatsapp_error');
    expect(error.message).toMatch(/no longer accepts the token/);
  });

  it('keeps the neutral wording when the probe itself fails', async () => {
    const error = await failWith(async () => {
      throw new WhapiError('Whapi request failed: timeout', 503);
    });
    expect(error.status).toBe(502);
    expect(error.message).toMatch(/does not let this number send right now/);
    expect(error.message).not.toMatch(/invalid or revoked|HTTP|401/);
    // What a person reads has no "WhatsApp API error:" in front.
    expect(error.message).toBe(`WhatsApp API error: ${error.reason}`);
  });

  it("logs the gateway's raw status, code, message and details", async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await failWith(async () => {
        throw new WhapiError('Whapi request failed: timeout', 503);
      });
      expect(log).toHaveBeenCalledWith(
        expect.stringContaining('[send-message] send failed'),
        expect.any(String),
        {
          status: 401,
          code: 401,
          message: 'Unauthorized',
          details: 'channel not authorized',
        }
      );
    } finally {
      log.mockRestore();
    }
  });
});

describe('sendMessageToConversation — the number is down', () => {
  const W1 = { id: 'w1', access_token: 'tok-w1' };
  const W2 = { id: 'w2', access_token: 'tok-w2', is_primary: false };
  const O1 = {
    id: 'o1',
    access_token: 'tok-o1',
    is_primary: false,
    provider: 'openwa',
  };
  const loggedOut = () => new WhapiError('Unauthorized', 401);
  /** Which number's token each gateway call used. */
  const whapiTokens = () =>
    (sendTextMessage.mock.calls as unknown as [{ token: string }][]).map(
      ([a]) => a.token
    );

  beforeEach(() => {
    sendTextMessage.mockClear();
    openwaSendText.mockClear();
    recheckNumber.mockClear();
    getChannelInfo.mockReset().mockResolvedValue({
      status: 'QR',
      authorized: false,
      phone: null,
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const send = (
    options: Parameters<typeof sendPathDb>[2],
    params: Partial<Parameters<typeof sendMessageToConversation>[2]> = {}
  ) => {
    const captured: CapturedWrites = {};
    return sendMessageToConversation(
      sendPathDb([], captured, options),
      'acct-1',
      {
        conversationId: 'cv-1',
        messageType: 'text',
        contentText: 'hi',
        ...params,
      }
    ).then(
      (result) => ({ result, captured, error: null }),
      (error: SendMessageError) => ({ result: null, captured, error })
    );
  };

  it('starts a new chat from the next number, and the chat stays on it', async () => {
    sendTextMessage.mockRejectedValueOnce(loggedOut());
    const { result, captured } = await send({ numbers: [W1, W2] });
    expect(result?.whatsappMessageId).toBe('wamid.text');
    expect(whapiTokens()).toEqual(['tok-w1', 'tok-w2']);
    expect(captured.message).toMatchObject({ channel_id: 'w2' });
    expect(captured.conversation).toMatchObject({ channel_id: 'w2' });
    // The stored status is put right at once, not at the next sweep.
    expect(recheckNumber).toHaveBeenCalledTimes(1);
    expect(recheckNumber).toHaveBeenCalledWith(expect.anything(), 'w1');
  });

  it('crosses to the other gateway when none is left on this one', async () => {
    sendTextMessage.mockRejectedValueOnce(loggedOut());
    const { captured } = await send({ numbers: [W1, O1] });
    expect(openwaSendText).toHaveBeenCalledTimes(1);
    expect(captured.message).toMatchObject({
      channel_id: 'o1',
      provider: 'openwa',
    });
  });

  it('never moves an ongoing chat: it says which number is down', async () => {
    sendTextMessage.mockRejectedValueOnce(loggedOut());
    const { error, captured } = await send({
      numbers: [W1, W2],
      conversation: { channel_id: 'w1' },
    });
    expect(whapiTokens()).toEqual(['tok-w1']);
    expect(captured.message).toBeUndefined();
    expect(error).toMatchObject({
      code: 'whatsapp_error',
      definite: true,
      downNumber: { id: 'w1', ongoing: true },
    });
  });

  it('nor a chat whose last message names only the kind of number', async () => {
    // Before migration 060 no exact number was stored. Trying the next one
    // of that kind would switch the customer to another without asking.
    sendTextMessage.mockRejectedValueOnce(loggedOut());
    const { error } = await send({
      numbers: [W1, W2],
      lastInbound: { provider: 'whapi', channel_id: null },
    });
    expect(whapiTokens()).toEqual(['tok-w1']);
    expect(error?.downNumber).toEqual({ id: 'w1', ongoing: true });
  });

  it('gives the refusal of the number it tried when there is no other', async () => {
    sendTextMessage.mockRejectedValueOnce(loggedOut());
    const { error } = await send({ numbers: [W1] });
    expect(sendTextMessage).toHaveBeenCalledTimes(1);
    expect(error?.message).toMatch(/logged out of WhatsApp/);
    expect(error?.downNumber).toEqual({ id: 'w1', ongoing: false });
  });

  it('stops after three numbers', async () => {
    sendTextMessage.mockRejectedValue(loggedOut());
    const more = ['w3', 'w4', 'w5'].map((id) => ({ ...W2, id }));
    const { error } = await send({ numbers: [W1, W2, ...more] });
    sendTextMessage.mockReset().mockResolvedValue({ messageId: 'wamid.text' });
    expect(error).toBeInstanceOf(SendMessageError);
    expect(recheckNumber).toHaveBeenCalledTimes(3);
  });

  it('never sends twice when the first send may have gone out', async () => {
    sendTextMessage.mockRejectedValueOnce(
      new WhapiError('Whapi request failed: timeout', 503)
    );
    const { error } = await send({ numbers: [W1, W2] });
    expect(sendTextMessage).toHaveBeenCalledTimes(1);
    expect(error).toMatchObject({ definite: false });
    expect(error?.downNumber).toBeUndefined();
  });

  it('a refusal about the customer moves nothing', async () => {
    sendTextMessage.mockRejectedValueOnce(new WhapiError('bad to', 400));
    const { error } = await send({ numbers: [W1, W2] });
    expect(sendTextMessage).toHaveBeenCalledTimes(1);
    expect(error?.downNumber).toBeUndefined();
    expect(recheckNumber).not.toHaveBeenCalled();
  });

  it('a caller that marks its row, or dedupes by a key, gets one attempt', async () => {
    for (const params of [
      { beforeGateway: async () => {} },
      { idempotencyKey: 'key-1' },
    ]) {
      sendTextMessage.mockClear().mockRejectedValueOnce(loggedOut());
      const { error } = await send({ numbers: [W1, W2] }, params);
      expect(sendTextMessage).toHaveBeenCalledTimes(1);
      expect(error?.downNumber).toEqual({ id: 'w1', ongoing: false });
    }
  });

  it('a number already stored as down is not checked again', async () => {
    sendTextMessage.mockRejectedValueOnce(loggedOut());
    await send({
      numbers: [{ ...W1, status: 'disconnected' }],
      conversation: { channel_id: 'w1' },
    });
    expect(recheckNumber).not.toHaveBeenCalled();
  });
});

describe('sendMessageToConversation — whether a failure is definite', () => {
  // The inbox offers Retry only for a definite failure. A retry after
  // one that may have gone out reaches the customer twice.
  async function failWith(thrown: unknown) {
    sendTextMessage.mockImplementationOnce(async () => {
      throw thrown;
    });
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const captured: CapturedWrites = {};
      const error = await sendMessageToConversation(
        sendPathDb([], captured),
        'acct-1',
        { conversationId: 'cv-1', messageType: 'text', contentText: 'hi' }
      ).then(
        () => null,
        (e: unknown) => e
      );
      expect(captured.message).toBeUndefined();
      expect(error).toBeInstanceOf(SendMessageError);
      return error as SendMessageError;
    } finally {
      log.mockRestore();
    }
  }

  it('is definite when the gateway refused with a 4xx', async () => {
    const error = await failWith(new WhapiError('bad recipient', 400));
    expect(error).toMatchObject({
      code: 'whatsapp_error',
      status: 502,
      definite: true,
    });
  });

  it.each([
    ['a timeout', new WhapiError('Whapi request failed: timeout', 503)],
    [
      'an accepted send with no id back',
      new WhapiError(
        'Whapi accepted the text message but returned no message id.',
        502
      ),
    ],
    ['a gateway 5xx', new WhapiError('Internal error', 500)],
    ['a 2xx body that is not JSON', new SyntaxError('Unexpected token <')],
  ])('is not definite after %s: it may have gone out', async (_, thrown) => {
    const error = await failWith(thrown);
    expect(error).toMatchObject({
      code: 'whatsapp_error',
      status: 502,
      definite: false,
    });
  });

  it('is definite for a malformed template row, found before the gateway call', async () => {
    sendTemplateMessage.mockClear();
    const error = await sendMessageToConversation(
      sendPathDb([{ id: 'tpl-bad', name: 'order_update', language: 'en' }], {}),
      'acct-1',
      {
        conversationId: 'cv-1',
        messageType: 'template',
        templateName: 'order_update',
      }
    ).then(
      () => null,
      (e: unknown) => e
    );
    expect(error).toMatchObject({
      code: 'template_malformed',
      status: 500,
      definite: true,
    });
    expect(sendTemplateMessage).not.toHaveBeenCalled();
  });

  it('is not definite when the sent message could not be saved', async () => {
    const captured: CapturedWrites = {};
    const inner = sendPathDb([], captured);
    const db = {
      from(table: string) {
        const builder = inner.from(table) as unknown as Record<string, unknown>;
        if (table === 'messages') {
          builder.single = async () => ({
            data: null,
            error: { message: 'insert denied' },
          });
        }
        return builder;
      },
    } as unknown as SupabaseClient;
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const error = await sendMessageToConversation(db, 'acct-1', {
        conversationId: 'cv-1',
        messageType: 'text',
        contentText: 'hi',
      }).then(
        () => null,
        (e: unknown) => e
      );
      expect(error).toMatchObject({
        code: 'db_error',
        status: 500,
        definite: false,
      });
    } finally {
      log.mockRestore();
    }
  });
});

describe('sendMessageToConversation — beforeGateway', () => {
  const params = { conversationId: 'cv-1', messageType: 'text' };
  const order: string[] = [];
  const hook = vi.fn(async () => void order.push('hook'));
  // Records each table read, in order with the hook and the gateway.
  const db = () => {
    const inner = sendPathDb([], {});
    return {
      from(table: string) {
        order.push(table);
        return inner.from(table);
      },
    } as unknown as SupabaseClient;
  };
  beforeEach(() => {
    order.length = 0;
    hook.mockClear();
    sendTextMessage.mockClear();
    sendTextMessage.mockImplementationOnce(async () => {
      order.push('gateway');
      return { messageId: 'wamid.text' };
    });
  });
  afterEach(() => {
    sendTextMessage.mockReset();
    sendTextMessage.mockResolvedValue({ messageId: 'wamid.text' });
  });

  it('runs once, after loading and right before the gateway', async () => {
    await sendMessageToConversation(db(), 'acct-1', {
      ...params,
      contentText: 'hi',
      beforeGateway: hook,
    });
    expect(hook).toHaveBeenCalledTimes(1);
    const at = order.indexOf('hook');
    expect(order.slice(0, at)).toContain('whatsapp_config');
    expect(order[at + 1]).toBe('gateway');
  });

  it('does not run when loading fails', async () => {
    const noConversation = {
      from: () => {
        const b: Record<string, unknown> = {
          select: () => b,
          eq: () => b,
          single: async () => ({ data: null, error: { message: 'down' } }),
        };
        return b;
      },
    } as unknown as SupabaseClient;
    await expect(
      sendMessageToConversation(noConversation, 'acct-1', {
        ...params,
        contentText: 'hi',
        beforeGateway: hook,
      })
    ).rejects.toMatchObject({ code: 'not_found' });
    // Nor when the pinned number is missing, found several reads later.
    await expect(
      sendMessageToConversation(db(), 'acct-1', {
        ...params,
        contentText: 'hi',
        provider: 'meta',
        requireProvider: true,
        beforeGateway: hook,
      })
    ).rejects.toMatchObject({ code: 'meta_not_connected' });
    expect(hook).not.toHaveBeenCalled();
  });

  it('a throw sends nothing and is not rewrapped as whatsapp_error', async () => {
    const refused = new Error('claim lost');
    await expect(
      sendMessageToConversation(db(), 'acct-1', {
        ...params,
        contentText: 'hi',
        beforeGateway: async () => {
          throw refused;
        },
      })
    ).rejects.toBe(refused);
    expect(sendTextMessage).not.toHaveBeenCalled();
  });
});

describe('sendMessageToConversation — OpenWA echo filed first', () => {
  it('adopts the echo row on 23505 instead of failing the send', async () => {
    const captured: CapturedWrites = {};
    const inner = sendPathDb([], captured, { provider: 'openwa' });
    const db = {
      from(table: string) {
        const builder = inner.from(table) as unknown as Record<string, unknown>;
        if (table === 'messages') {
          builder.single = async () => ({
            data: null,
            error: { code: '23505', message: 'duplicate key' },
          });
        }
        return builder;
      },
      rpc: without323(async () => ({ data: { allowed: true }, error: null })),
    } as unknown as SupabaseClient;
    adminWrites.length = 0;
    const result = await sendMessageToConversation(db, 'acct-1', {
      conversationId: 'cv-1',
      messageType: 'text',
      contentText: 'hi',
      senderUserId: 'user-9',
    });
    expect(result).toEqual({
      messageId: 'msg-adopted',
      whatsappMessageId: 'owa.text',
    });
    const adopt = adminWrites.find((w) => w.table === 'messages');
    expect(adopt?.row).toMatchObject({
      sender_id: 'user-9',
      content_type: 'text',
      content_text: 'hi',
      provider: 'openwa',
    });
    expect(adopt?.row).not.toHaveProperty('message_id');
    // The status webhook may already have moved the echo row to
    // delivered/read; the ladder is forward-only, so the adopt must not
    // write 'sent' over it.
    expect(adopt?.row).not.toHaveProperty('status');
    expect(adopt?.filters).toEqual([
      ['conversation_id', 'cv-1'],
      ['message_id', 'owa.text'],
    ]);
  });
});

describe('sendMessageToConversation — new-chat limit (migration 068)', () => {
  function withCheck(
    result: unknown,
    provider: 'whapi' | 'meta' | 'openwa' = 'whapi'
  ) {
    const captured: CapturedWrites = {};
    const inner = sendPathDb([], captured, { provider });
    const rpc = vi.fn(async () => result);
    const db = {
      from: (table: string) => inner.from(table),
      rpc: without323(rpc),
    } as unknown as SupabaseClient;
    return { db, rpc, captured };
  }

  it("refuses a person's new chat when the check says so, before the gateway", async () => {
    sendTextMessage.mockClear();
    const { db, rpc } = withCheck({
      data: {
        blocked: true,
        rule: 'daily_user',
        block_id: 'b-1',
        unlockable: true,
        detail: { started: 20, limit: 20 },
        is_start: true,
      },
      error: null,
    });
    const error = await sendMessageToConversation(db, 'acct-1', {
      conversationId: 'cv-1',
      messageType: 'text',
      contentText: 'Hello',
      senderUserId: 'u-1',
    }).then(
      () => null,
      (e: unknown) => e
    );
    expect(error).toMatchObject({
      code: 'restricted',
      status: 429,
      definite: true,
      rule: 'daily_user',
      blockId: 'b-1',
      unlockable: true,
      detail: { started: 20, limit: 20 },
    });
    expect((error as Error).message).toMatch(/started 20 new chats today/);
    expect(rpc).toHaveBeenCalledWith('team_activity_start_check', {
      p_conversation: 'cv-1',
      p_channel_id: 'cfg-1',
      p_text: 'Hello',
    });
    expect(sendTextMessage).not.toHaveBeenCalled();
  });

  it('sends when the check allows it', async () => {
    sendTextMessage.mockClear();
    const { db, captured } = withCheck({
      data: { blocked: false },
      error: null,
    });
    await sendMessageToConversation(db, 'acct-1', {
      conversationId: 'cv-1',
      messageType: 'text',
      contentText: 'Hello',
      senderUserId: 'u-1',
    });
    expect(sendTextMessage).toHaveBeenCalledTimes(1);
    expect(captured.message).toMatchObject({ sender_id: 'u-1' });
  });

  function withJev(minP = 0.85, unlockUsed = false) {
    sendTextMessage.mockClear();
    coldPitch.mockReset();
    const captured: CapturedWrites = {};
    const inner = sendPathDb([], captured, { provider: 'whapi' });
    const rpc = vi.fn(async (name: string) =>
      name === 'team_activity_record_block'
        ? { data: 'b-jev', error: null }
        : {
            data: {
              blocked: false,
              is_start: true,
              unlock_used: unlockUsed,
              jev: { enabled: true, min_p: minP },
            },
            error: null,
          }
    );
    const db = {
      from: (table: string) => inner.from(table),
      rpc: without323(rpc),
    } as unknown as SupabaseClient;
    const send = () =>
      sendMessageToConversation(db, 'acct-1', {
        conversationId: 'cv-1',
        messageType: 'text',
        contentText: 'Great loan offers for you!',
        senderUserId: 'u-1',
      }).then(
        () => null,
        (e: unknown) => e
      );
    return { rpc, send, captured };
  }

  it.each([
    [
      'a template: its body and parameters, never the caller text',
      {
        messageType: 'template',
        templateName: 'order_update',
        templateParams: ['Great loan', 'offers'],
        contentText: 'ok thanks',
      },
      [/Great loan[^]*offers/],
    ],
    [
      'a list: header, footer, button and rows',
      {
        messageType: 'interactive',
        interactivePayload: {
          kind: 'list' as const,
          header: 'head-text',
          body: 'body-text',
          footer: 'foot-text',
          button_label: 'open-text',
          sections: [
            {
              title: 'sect-text',
              rows: [{ id: 'r', title: 'row-text', description: 'desc-text' }],
            },
          ],
        },
      },
      ['head', 'body', 'foot', 'open', 'sect', 'row', 'desc'].map(
        (w) => new RegExp(`${w}-text`)
      ),
    ],
  ])('judges what is sent: %s', async (_name, params, seen) => {
    const { rpc } = withJev(0.5);
    coldPitch.mockResolvedValue(0.9);
    const inner = sendPathDb([TEMPLATE_ROW], {}, { provider: 'whapi' });
    const db = {
      from: (table: string) => inner.from(table),
      rpc: without323(rpc),
    } as unknown as SupabaseClient;
    await expect(
      sendMessageToConversation(db, 'acct-1', {
        conversationId: 'cv-1',
        senderUserId: 'u-1',
        ...params,
      })
    ).rejects.toMatchObject({ rule: 'jev_cold_pitch' });
    const judged = String((coldPitch.mock.calls as unknown[][])[0]?.[1]);
    for (const part of seen) expect(judged).toMatch(part);
    expect(judged).not.toMatch(/ok thanks/);
  });

  it('refuses a start Jev reads as a cold pitch at or over the threshold', async () => {
    const { rpc, send } = withJev(0.85);
    coldPitch.mockResolvedValue(0.85);
    const error = await send();
    expect(coldPitch).toHaveBeenCalledWith(
      'acct-1',
      'Great loan offers for you!'
    );
    expect(error).toMatchObject({
      code: 'restricted',
      status: 429,
      rule: 'jev_cold_pitch',
      blockId: 'b-jev',
      unlockable: true,
      detail: { p: 0.85 },
    });
    expect(rpc).toHaveBeenCalledWith('team_activity_record_block', {
      p_conversation: 'cv-1',
      p_channel_id: 'cfg-1',
      p_rule: 'jev_cold_pitch',
      p_detail: { p: 0.85 },
    });
    expect(sendTextMessage).not.toHaveBeenCalled();
  });

  it('sends when Jev is under the threshold', async () => {
    const { rpc, send } = withJev(0.85);
    coldPitch.mockResolvedValue(0.84);
    expect(await send()).toBeNull();
    expect(rpc).not.toHaveBeenCalledWith(
      'team_activity_record_block',
      expect.anything()
    );
    expect(sendTextMessage).toHaveBeenCalledTimes(1);
  });

  it('sends when Jev fails (no figure)', async () => {
    const { send } = withJev(0.5);
    coldPitch.mockResolvedValue(null);
    expect(await send()).toBeNull();
    expect(sendTextMessage).toHaveBeenCalledTimes(1);
  });

  it('skips Jev when an unlock was spent on this send', async () => {
    const { send } = withJev(0.5, true);
    coldPitch.mockResolvedValue(0.99);
    expect(await send()).toBeNull();
    expect(coldPitch).not.toHaveBeenCalled();
    expect(sendTextMessage).toHaveBeenCalledTimes(1);
  });

  // The SQL spends an unlock only when a rule would block; an unused
  // one is reported as available and spent here only for Jev.
  function withUnlock(check: Record<string, unknown>, spent = true) {
    sendTextMessage.mockClear();
    adminRpc.mockClear();
    coldPitch.mockReset();
    const captured: CapturedWrites = {};
    const inner = sendPathDb([], captured, { provider: 'whapi' });
    const rpc = vi.fn(async (name: string) =>
      name === 'team_activity_start_check'
        ? { data: { blocked: false, is_start: true, ...check }, error: null }
        : name === 'team_activity_use_unlock'
          ? { data: spent, error: null }
          : { data: 'b-jev', error: null }
    );
    const db = {
      from: (table: string) => inner.from(table),
      rpc: without323(rpc),
    } as unknown as SupabaseClient;
    const send = () =>
      sendMessageToConversation(db, 'acct-1', {
        conversationId: 'cv-1',
        messageType: 'text',
        contentText: 'Great loan offers for you!',
        senderUserId: 'u-1',
      }).then(
        () => null,
        (e: unknown) => e
      );
    return { rpc, send };
  }
  const JEV_ON = { jev: { enabled: true, min_p: 0.5 } };

  it('spends an available unlock when Jev would refuse, and sends', async () => {
    const { rpc, send } = withUnlock({ ...JEV_ON, unlock_available: true });
    coldPitch.mockResolvedValue(0.99);
    expect(await send()).toBeNull();
    expect(rpc).toHaveBeenCalledWith('team_activity_use_unlock', {
      p_conversation: 'cv-1',
    });
    expect(rpc).not.toHaveBeenCalledWith(
      'team_activity_record_block',
      expect.anything()
    );
    expect(sendTextMessage).toHaveBeenCalledTimes(1);
  });

  it('refuses when the available unlock cannot be spent', async () => {
    const { rpc, send } = withUnlock(
      { ...JEV_ON, unlock_available: true },
      false
    );
    coldPitch.mockResolvedValue(0.99);
    expect(await send()).toMatchObject({ rule: 'jev_cold_pitch' });
    expect(rpc).toHaveBeenCalledWith('team_activity_use_unlock', {
      p_conversation: 'cv-1',
    });
    expect(sendTextMessage).not.toHaveBeenCalled();
  });

  it('leaves an available unlock alone when Jev does not refuse', async () => {
    const { rpc, send } = withUnlock({ ...JEV_ON, unlock_available: true });
    coldPitch.mockResolvedValue(0.1);
    expect(await send()).toBeNull();
    expect(rpc).not.toHaveBeenCalledWith(
      'team_activity_use_unlock',
      expect.anything()
    );
  });

  it('gives a spent unlock back when the gateway definitely refused', async () => {
    const { rpc, send } = withUnlock({ unlock_used: true });
    sendTextMessage.mockImplementationOnce(async () => {
      throw new WhapiError('bad recipient', 400);
    });
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const error = await send();
    log.mockRestore();
    expect(error).toMatchObject({ code: 'whatsapp_error', definite: true });
    // On the service role, for the person who sent: nobody gives their own
    // unlock back while a send is under way (334).
    expect(adminRpc).toHaveBeenCalledWith('team_activity_return_unlock', {
      p_account: 'acct-1',
      p_user: 'u-1',
      p_conversation: 'cv-1',
    });
    expect(rpc).not.toHaveBeenCalledWith(
      'team_activity_release_unlock',
      expect.anything()
    );
  });

  it("gives it back on the sender's own client until 334 is applied", async () => {
    const { rpc, send } = withUnlock({ unlock_used: true });
    adminRpc.mockResolvedValueOnce({
      data: null,
      error: { code: 'PGRST202', message: 'no function' },
    });
    sendTextMessage.mockImplementationOnce(async () => {
      throw new WhapiError('bad recipient', 400);
    });
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    await send();
    log.mockRestore();
    expect(rpc).toHaveBeenCalledWith('team_activity_release_unlock', {
      p_conversation: 'cv-1',
    });
  });

  it('keeps a spent unlock when the send may have gone out', async () => {
    const { send } = withUnlock({ unlock_used: true });
    sendTextMessage.mockImplementationOnce(async () => {
      throw new WhapiError('Whapi request failed: timeout', 503);
    });
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const error = await send();
    log.mockRestore();
    expect(error).toMatchObject({ code: 'whatsapp_error', definite: false });
    expect(adminRpc).not.toHaveBeenCalled();
  });

  it('checks the rendered body of a template send', async () => {
    const captured: CapturedWrites = {};
    const inner = sendPathDb([TEMPLATE_ROW], captured, { provider: 'whapi' });
    const rpc = vi.fn(async () => ({ data: { blocked: false }, error: null }));
    const db = {
      from: (table: string) => inner.from(table),
      rpc: without323(rpc),
    } as unknown as SupabaseClient;
    await sendMessageToConversation(db, 'acct-1', {
      conversationId: 'cv-1',
      messageType: 'template',
      templateName: 'order_update',
      templateParams: ['A123', 'Friday'],
      senderUserId: 'u-1',
    });
    expect(rpc).toHaveBeenCalledWith('team_activity_start_check', {
      p_conversation: 'cv-1',
      p_channel_id: 'cfg-1',
      p_text: 'Your order A123 ships on Friday',
    });
  });

  it('does not ask for a send no person made', async () => {
    const { db, rpc } = withCheck({ data: { blocked: true }, error: null });
    await sendMessageToConversation(db, 'acct-1', {
      conversationId: 'cv-1',
      messageType: 'text',
      contentText: 'Your order shipped',
    });
    expect(rpc).not.toHaveBeenCalled();
  });

  it("refuses a person's new chat on an OpenWA number too (145)", async () => {
    openwaSendText.mockClear();
    const { db, rpc } = withCheck(
      {
        data: {
          blocked: true,
          rule: 'daily_number',
          block_id: 'b-2',
          unlockable: false,
          detail: { started: 50, limit: 50 },
        },
        error: null,
      },
      'openwa'
    );
    const error = await sendMessageToConversation(db, 'acct-1', {
      conversationId: 'cv-1',
      messageType: 'text',
      contentText: 'Hello',
      senderUserId: 'u-1',
    }).then(
      () => null,
      (e: unknown) => e
    );
    expect(error).toMatchObject({ code: 'restricted', status: 429 });
    expect(rpc).toHaveBeenCalledWith('team_activity_start_check', {
      p_conversation: 'cv-1',
      p_channel_id: 'cfg-1',
      p_text: 'Hello',
    });
    expect(openwaSendText).not.toHaveBeenCalled();
  });

  it('does not ask for a bot send on an OpenWA number', async () => {
    openwaSendText.mockClear();
    const { db, rpc } = withCheck(
      { data: { blocked: true }, error: null },
      'openwa'
    );
    await sendMessageToConversation(db, 'acct-1', {
      conversationId: 'cv-1',
      messageType: 'text',
      contentText: 'Your order shipped',
    });
    expect(rpc).not.toHaveBeenCalledWith(
      'team_activity_start_check',
      expect.anything()
    );
    expect(openwaSendText).toHaveBeenCalledTimes(1);
  });

  it('refuses an API start over the number daily limit (204), before the gateway', async () => {
    openwaSendText.mockClear();
    autoCheck.mockClear();
    autoCheck.mockResolvedValueOnce({
      blocked: true,
      limit: 30,
    });
    const { db } = withCheck(
      { data: { blocked: false }, error: null },
      'openwa'
    );
    const error = await sendMessageToConversation(db, 'acct-1', {
      conversationId: 'cv-1',
      messageType: 'text',
      contentText: 'Hello',
      surface: 'api',
      enforceNumberDailyLimit: true,
    }).then(
      () => null,
      (e: unknown) => e
    );
    expect(error).toMatchObject({
      code: 'number_daily_limit',
      status: 429,
      definite: true,
    });
    expect((error as Error).message).toMatch(/started 30 new chats today/);
    expect(autoCheck).toHaveBeenCalledWith(
      expect.anything(),
      'acct-1',
      'cv-1',
      expect.objectContaining({ id: 'cfg-1', provider: 'openwa' })
    );
    expect(openwaSendText).not.toHaveBeenCalled();
  });

  it('does not ask unless the caller opts in, or for the Meta number', async () => {
    autoCheck.mockClear();
    const { db } = withCheck({ data: { blocked: false }, error: null });
    await sendMessageToConversation(db, 'acct-1', {
      conversationId: 'cv-1',
      messageType: 'text',
      contentText: 'Your order shipped',
    });
    const meta = withCheck({ data: { blocked: false }, error: null }, 'meta');
    await sendMessageToConversation(meta.db, 'acct-1', {
      conversationId: 'cv-1',
      messageType: 'text',
      contentText: 'Hello',
      enforceNumberDailyLimit: true,
    });
    expect(autoCheck).not.toHaveBeenCalled();
  });

  it("does not ask for a person's send on the Meta number", async () => {
    metaSendText.mockClear();
    const { db, rpc } = withCheck(
      { data: { blocked: true }, error: null },
      'meta'
    );
    await sendMessageToConversation(db, 'acct-1', {
      conversationId: 'cv-1',
      messageType: 'text',
      contentText: 'Hello',
      senderUserId: 'u-1',
    });
    expect(rpc).not.toHaveBeenCalledWith(
      'team_activity_start_check',
      expect.anything()
    );
    expect(metaSendText).toHaveBeenCalledTimes(1);
  });
});

describe('sendMessageToConversation — a chat shared with a coordinator (migration 133)', () => {
  const COORDINATOR = 'u-coord';

  /**
   * The coordinator's view of a colleague's chat: `shared` decides what
   * coordinator_share_grants answers (and can_view_conversation the
   * opposite, as for a coordinator who sees the chat only by the share).
   * The RLS client's summary UPDATE matches `updateRows`.
   */
  function sharedChat(opts: {
    shared: boolean;
    channelId: string | null;
    updateRows?: unknown[];
  }) {
    const captured: CapturedWrites = {};
    const inner = sendPathDb([], captured, {
      conversation: {
        user_id: 'u-owner',
        assigned_agent_id: null,
        channel_id: opts.channelId,
        send_channel_id: null,
      },
      conversationUpdateRows: opts.updateRows ?? [],
    });
    const rpc = vi.fn(async (fn: string) => {
      if (fn === 'coordinator_share_grants')
        return { data: opts.shared, error: null };
      if (fn === 'can_view_conversation')
        return { data: !opts.shared, error: null };
      // The sender may use the number the send resolved to, so filling
      // in an empty thread number is attempted (recordConversationNumber).
      if (fn === 'can_use_channel') return { data: true, error: null };
      return { data: { blocked: false }, error: null };
    });
    const db = {
      from: (table: string) => inner.from(table),
      rpc: without323(rpc),
    } as unknown as SupabaseClient;
    return { db, rpc, captured };
  }

  const reply = {
    conversationId: 'cv-1',
    messageType: 'text',
    contentText: 'The bank needs your salary letter',
    senderUserId: COORDINATOR,
  };

  const summaryWrites = () =>
    adminWrites.filter((w) => w.table === 'conversations');

  it("updates the shared chat's last message through the service role, confined to it", async () => {
    adminWrites.length = 0;
    sendTextMessage.mockClear();
    const { db, rpc, captured } = sharedChat({
      shared: true,
      channelId: 'cfg-1',
    });
    await sendMessageToConversation(db, 'acct-1', reply);

    expect(sendTextMessage).toHaveBeenCalledTimes(1);
    expect(captured.message).toMatchObject({
      sender_id: COORDINATOR,
      channel_id: 'cfg-1',
    });
    expect(rpc).toHaveBeenCalledWith('coordinator_share_grants', {
      p_conversation_id: 'cv-1',
    });
    expect(summaryWrites()).toEqual([
      {
        table: 'conversations',
        row: expect.objectContaining({
          last_message_text: 'The bank needs your salary letter',
        }),
        filters: [
          ['id', 'cv-1'],
          ['account_id', 'acct-1'],
        ],
      },
    ]);
  });

  it('leaves a 0-row summary update alone for anyone the share does not explain', async () => {
    adminWrites.length = 0;
    const { db } = sharedChat({ shared: false, channelId: 'cfg-1' });
    await sendMessageToConversation(db, 'acct-1', reply);
    expect(summaryWrites()).toEqual([]);
  });

  it('asks nothing when the RLS update reached the row', async () => {
    adminWrites.length = 0;
    const { db, rpc } = sharedChat({
      shared: true,
      channelId: 'cfg-1',
      updateRows: [{ id: 'cv-1' }],
    });
    await sendMessageToConversation(db, 'acct-1', reply);
    expect(summaryWrites()).toEqual([]);
    expect(rpc).not.toHaveBeenCalledWith(
      'coordinator_share_grants',
      expect.anything()
    );
  });

  it("refuses, before the gateway, a reply on a number that is not the chat's own", async () => {
    sendTextMessage.mockClear();
    // No number on the thread yet: the send would go out on the primary,
    // which the messages INSERT policy refuses for a coordinator.
    const { db, captured } = sharedChat({ shared: true, channelId: null });
    const error = await sendMessageToConversation(db, 'acct-1', reply).then(
      () => null,
      (e: unknown) => e
    );
    expect(error).toMatchObject({
      code: 'shared_chat_number',
      status: 409,
      definite: true,
    });
    expect(sendTextMessage).not.toHaveBeenCalled();
    expect(captured.message).toBeUndefined();
  });

  it('still sends from a thread with no number for a sender who sees it normally', async () => {
    sendTextMessage.mockClear();
    const { db, captured } = sharedChat({ shared: false, channelId: null });
    await sendMessageToConversation(db, 'acct-1', reply);
    expect(sendTextMessage).toHaveBeenCalledTimes(1);
    expect(captured.message).toMatchObject({ channel_id: 'cfg-1' });
    // …and the thread is stamped with its number, as before.
    expect(captured.conversation).toMatchObject({ channel_id: 'cfg-1' });
  });
});

describe('gatewayErrorFields', () => {
  it('reads the shared fields off any error without knowing its class', () => {
    expect(gatewayErrorFields(new WhapiError('nope', 403, 7, 'why'))).toEqual({
      status: 403,
      code: 7,
      message: 'nope',
      details: 'why',
    });
    expect(gatewayErrorFields(new Error('plain'))).toEqual({
      status: null,
      code: null,
      message: 'plain',
      details: null,
    });
    expect(gatewayErrorFields('text')).toMatchObject({ message: 'text' });
    expect(gatewayErrorFields(null)).toMatchObject({ status: null });
  });
});

describe('media_url validation', () => {
  const STORAGE = 'http://localhost:8000';

  it('accepts https URLs and our own public storage over http', () => {
    expect(isAcceptableMediaUrl('https://cdn.example.com/a.jpg', STORAGE)).toBe(
      true
    );
    expect(
      isAcceptableMediaUrl(
        `${STORAGE}/storage/v1/object/public/chat-media/account-1/a.jpg`,
        STORAGE
      )
    ).toBe(true);
  });

  it('rejects other schemes, relative paths, and look-alike storage paths', () => {
    for (const url of [
      'http://attacker.example/a.jpg',
      'http://169.254.169.254/latest/meta-data',
      'file:///etc/passwd',
      'ftp://example.com/a.jpg',
      '/api/whatsapp/media/123',
      'javascript:alert(1)',
      'not a url',
      'https://user:pass@example.com/a.jpg',
      `${STORAGE}/auth/v1/admin/users`,
      `${STORAGE}/storage/v1/object/public/../../../auth/v1/user`,
      `https://example.com/${'a'.repeat(2100)}`,
    ]) {
      expect(isAcceptableMediaUrl(url, STORAGE), url).toBe(false);
    }
    expect(
      isAcceptableMediaUrl(
        `${STORAGE}/storage/v1/object/public/chat-media/a.jpg`,
        undefined
      )
    ).toBe(false);
  });

  it('400s a send whose media_url is not https', () => {
    expect(() =>
      validateSendMessageParams({
        messageType: 'image',
        mediaUrl: 'http://attacker.example/a.jpg',
      })
    ).toThrow(/https/);
    // Even on a non-media type — the send core persists media_url always.
    expect(() =>
      validateSendMessageParams({
        messageType: 'text',
        contentText: 'hi',
        mediaUrl: 'file:///etc/passwd',
      })
    ).toThrow(SendMessageError);
    expect(() =>
      validateSendMessageParams({
        messageType: 'image',
        mediaUrl: 'https://cdn.example.com/a.jpg',
      })
    ).not.toThrow();
  });

  it('short-circuits sendMessageToConversation before any query', async () => {
    await expectSendError(
      {
        conversationId: 'cv-1',
        messageType: 'document',
        mediaUrl: 'http://127.0.0.1:54321/rest/v1/',
      },
      400,
      /https/
    );
  });
});

describe('maySendFromPersonal (migration 190)', () => {
  const personal = { id: 'ch-p', personalUserId: 'owner-1' };

  function rpcDb(result: unknown) {
    const rpc = vi.fn(async () => {
      if (result instanceof Error) throw result;
      return result;
    });
    return { db: { rpc } as unknown as SupabaseClient, rpc };
  }

  it('does not treat a null personalUserId as an owner match', async () => {
    // The isPersonal gate lives in the caller; this function never
    // short-circuits on a missing owner, it asks the database.
    const { db, rpc } = rpcDb({ data: false, error: null });
    expect(
      await maySendFromPersonal(
        db,
        'acct-1',
        { id: 'ch-1', personalUserId: null },
        'agent-1'
      )
    ).toBe(false);
    expect(rpc).toHaveBeenCalledTimes(1);
  });

  it('allows the owner without a round trip', async () => {
    const { db, rpc } = rpcDb({ data: false, error: null });
    expect(await maySendFromPersonal(db, 'acct-1', personal, 'owner-1')).toBe(
      true
    );
    expect(rpc).not.toHaveBeenCalled();
  });

  it('refuses another agent when can_use_channel says no', async () => {
    const { db, rpc } = rpcDb({ data: false, error: null });
    expect(await maySendFromPersonal(db, 'acct-1', personal, 'agent-2')).toBe(
      false
    );
    expect(rpc).toHaveBeenCalledWith('can_use_channel', {
      p_account_id: 'acct-1',
      p_channel_id: 'ch-p',
    });
  });

  it('allows a team leader or admin when can_use_channel says yes', async () => {
    const { db } = rpcDb({ data: true, error: null });
    expect(await maySendFromPersonal(db, 'acct-1', personal, 'lead-1')).toBe(
      true
    );
  });

  it('fails closed on an rpc error, a throw or a non-boolean', async () => {
    for (const result of [
      { data: true, error: { message: 'boom' } },
      new Error('network'),
      { data: 'true', error: null },
    ]) {
      const { db } = rpcDb(result);
      expect(await maySendFromPersonal(db, 'acct-1', personal, 'lead-1')).toBe(
        false
      );
    }
  });

  it('refuses a send with no sender (bot, API, system)', async () => {
    const { db, rpc } = rpcDb({ data: true, error: null });
    expect(await maySendFromPersonal(db, 'acct-1', personal, null)).toBe(false);
    expect(await maySendFromPersonal(db, 'acct-1', personal, undefined)).toBe(
      false
    );
    expect(rpc).not.toHaveBeenCalled();
  });
});

describe('recordConversationNumber', () => {
  function stampDb(rpcResult: unknown, updateError: unknown = null) {
    const rpc = vi.fn(async () => rpcResult);
    const isNull = vi.fn(async () => ({ error: updateError }));
    const eq: () => unknown = vi.fn(() => ({ eq, is: isNull }));
    const update = vi.fn(() => ({ eq }));
    const from = vi.fn(() => ({ update }));
    return {
      db: { rpc, from } as unknown as SupabaseClient,
      rpc,
      update,
      isNull,
    };
  }

  it('does not attempt the stamp for a number the sender may not use', async () => {
    // The production refusal: an agent's send went out on a number they
    // are not allocated to, and the guard refused the fill-in.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { db, rpc, update } = stampDb({ data: false, error: null });
    await recordConversationNumber(db, 'acct-1', 'conv-1', 'ch-2', 'agent-1');
    expect(rpc).toHaveBeenCalledWith('can_use_channel', {
      p_account_id: 'acct-1',
      p_channel_id: 'ch-2',
    });
    expect(update).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('skips the stamp when the check itself fails', async () => {
    const { db, update } = stampDb({ data: null, error: { message: 'x' } });
    await recordConversationNumber(db, 'acct-1', 'conv-1', 'ch-2', 'agent-1');
    expect(update).not.toHaveBeenCalled();
  });

  it('fills an empty number the sender may use, and only an empty one', async () => {
    const { db, update, isNull } = stampDb({ data: true, error: null });
    await recordConversationNumber(db, 'acct-1', 'conv-1', 'ch-1', 'agent-1');
    expect(update).toHaveBeenCalledWith({ channel_id: 'ch-1' });
    expect(isNull).toHaveBeenCalledWith('channel_id', null);
  });

  it('stamps without asking when there is no sender (service role)', async () => {
    const { db, rpc, update } = stampDb({ data: false, error: null });
    await recordConversationNumber(db, 'acct-1', 'conv-1', 'ch-1', null);
    expect(rpc).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith({ channel_id: 'ch-1' });
  });
});

describe('sendMessageToConversation — the server records, the person is asked first (323)', () => {
  const ask = {
    conversationId: 'cv-1',
    messageType: 'text',
    contentText: 'Hello',
    senderUserId: 'u-1',
  } as const;

  function withAnswer(
    answer: unknown,
    provider: 'whapi' | 'openwa' = 'whapi',
    mayUseNumber = true
  ) {
    const captured: CapturedWrites = {};
    const inner = sendPathDb([], captured, { provider });
    const rpc = vi.fn(async (fn: string) =>
      fn === 'message_send_allowed'
        ? answer
        : fn === 'can_use_channel'
          ? { data: mayUseNumber, error: null }
          : { data: { blocked: false }, error: null }
    );
    const db = {
      from: (table: string) => inner.from(table),
      rpc,
    } as unknown as SupabaseClient;
    return { db, rpc, captured };
  }

  beforeEach(() => {
    sendTextMessage.mockClear();
    adminWrites.length = 0;
    adminInserts.rows.length = 0;
    adminInserts.error = null;
  });

  it('asks about this chat and the number the send resolved to', async () => {
    const { db, rpc } = withAnswer({ data: true, error: null });
    await sendMessageToConversation(db, 'acct-1', ask);
    expect(rpc).toHaveBeenCalledWith('message_send_allowed', {
      p_conversation: 'cv-1',
      p_channel: 'cfg-1',
    });
  });

  it('writes the message, summary and number with the server client only', async () => {
    const { db, captured } = withAnswer({ data: true, error: null });
    const sent = await sendMessageToConversation(db, 'acct-1', ask);
    expect(sent.messageId).toBe('msg-server');
    expect(captured).toEqual({});
    expect(adminInserts.rows).toHaveLength(1);
    expect(adminInserts.rows[0]).toMatchObject({
      table: 'messages',
      row: {
        conversation_id: 'cv-1',
        sender_type: 'agent',
        sender_id: 'u-1',
        channel_id: 'cfg-1',
        status: 'sent',
      },
    });
    const chat = adminWrites.filter((w) => w.table === 'conversations');
    expect(chat).toHaveLength(2);
    expect(chat[0].row).toMatchObject({ last_message_text: 'Hello' });
    expect(chat[1].row).toEqual({ channel_id: 'cfg-1' });
    expect(chat[1].filters).toContainEqual(['channel_id', null]);
    for (const write of chat) {
      expect(write.filters).toContainEqual(['id', 'cv-1']);
      expect(write.filters).toContainEqual(['account_id', 'acct-1']);
    }
  });

  it('never stamps a number the person may not use', async () => {
    const { db } = withAnswer({ data: true, error: null }, 'whapi', false);
    await sendMessageToConversation(db, 'acct-1', ask);
    expect(adminWrites.map((w) => w.row)).not.toContainEqual({
      channel_id: 'cfg-1',
    });
  });

  it.each([
    ['no', { data: false, error: null }, 'not_allowed', 403],
    ['nothing', { data: null, error: null }, 'not_allowed', 403],
    [
      'an error',
      { data: null, error: { code: '57014' } },
      'send_check_failed',
      503,
    ],
  ])('%s: refused before the gateway', async (_what, answer, code, status) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { db, captured } = withAnswer(answer);
    await expect(
      sendMessageToConversation(db, 'acct-1', ask)
    ).rejects.toMatchObject({ code, status, definite: true });
    expect(sendTextMessage).not.toHaveBeenCalled();
    expect(adminInserts.rows).toEqual([]);
    expect(adminWrites).toEqual([]);
    expect(captured).toEqual({});
    log.mockRestore();
  });

  it('adopts the OpenWA echo when the server insert meets it', async () => {
    adminInserts.error = { code: '23505' };
    const { db } = withAnswer({ data: true, error: null }, 'openwa');
    const sent = await sendMessageToConversation(db, 'acct-1', ask);
    expect(sent.messageId).toBe('msg-adopted');
    const adopted = adminWrites.find((w) => w.table === 'messages');
    expect(adopted?.row).toMatchObject({ sender_id: 'u-1' });
    expect(adopted?.row).not.toHaveProperty('status');
  });

  it('a database without 323: the session still records it', async () => {
    const { db, captured } = withAnswer({
      data: null,
      error: { code: 'PGRST202' },
    });
    await sendMessageToConversation(db, 'acct-1', ask);
    expect(captured.message).toMatchObject({ sender_id: 'u-1' });
    expect(adminInserts.rows).toEqual([]);
  });

  it('asks nothing of a send no person makes', async () => {
    const { db, rpc, captured } = withAnswer({ data: false, error: null });
    await sendMessageToConversation(db, 'acct-1', {
      ...ask,
      senderUserId: undefined,
    });
    expect(rpc).not.toHaveBeenCalledWith(
      'message_send_allowed',
      expect.anything()
    );
    expect(captured.message).toMatchObject({ sender_id: null });
  });
});
