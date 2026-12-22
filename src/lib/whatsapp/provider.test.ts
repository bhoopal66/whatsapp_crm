import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { MessageTemplate } from '@/types';

const metaSend = vi.fn();
const whapiSend = vi.fn();
const getChannelInfo = vi.fn();
const whapiGetMessage = vi.fn();

// While a module is poisoned, every function it exports (bar the error
// classes) throws, so a test can prove an OpenWA channel never reaches
// the Whapi or Meta client — the bug an `else` branch used to hide.
const gate = vi.hoisted(() => {
  const poisoned = { whapi: false, meta: false };
  function guard(
    mod: 'whapi' | 'meta',
    exports: Record<string, unknown>
  ): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(exports)) {
      // Classes (WhapiError, MetaError) stay real: `instanceof` decides
      // the failure wording.
      out[name] =
        typeof value === 'function' && !/^[A-Z]/.test(name)
          ? (...args: unknown[]) => {
              if (poisoned[mod]) throw new Error(`${mod}.${name} was called`);
              return (value as (...a: unknown[]) => unknown)(...args);
            }
          : value;
    }
    return out;
  }
  return { poisoned, guard };
});

const openwaMock = vi.hoisted(() => ({
  sendTextMessage: vi.fn(),
  sendMediaMessage: vi.fn(),
  sendTemplateMessage: vi.fn(),
  sendInteractiveButtons: vi.fn(),
  sendInteractiveList: vi.fn(),
  sendReactionMessage: vi.fn(),
  getMediaUrl: vi.fn(),
  downloadMedia: vi.fn(),
  getContactProfilePicture: vi.fn(),
  getSession: vi.fn(),
}));

// The real error classes (and `describeChannelStatus`) stay: the
// failure wording is chosen by `instanceof` and capability getters.
vi.mock('./meta-api', async (importOriginal) =>
  gate.guard('meta', {
    ...(await importOriginal<Record<string, unknown>>()),
    sendTemplateMessage: (...args: unknown[]) => metaSend(...args),
  })
);
vi.mock('./whapi-api', async (importOriginal) =>
  gate.guard('whapi', {
    ...(await importOriginal<Record<string, unknown>>()),
    sendTemplateMessage: (...args: unknown[]) => whapiSend(...args),
    getChannelInfo: (...args: unknown[]) => getChannelInfo(...args),
    getMessage: (...args: unknown[]) => whapiGetMessage(...args),
  })
);
vi.mock('./openwa-api', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ...openwaMock,
}));

import {
  describeSendFailure,
  downloadMedia,
  explainSendFailure,
  fetchInboundMessage,
  getContactProfilePicture,
  getMediaUrl,
  getNumberSafetyRating,
  isChannelLevelFailure,
  isDefiniteSendRefusal,
  isRecipientNotOnWhatsApp,
  plainSendFailure,
  probeChannel,
  sendInteractiveButtons,
  sendInteractiveList,
  sendMedia,
  sendReaction,
  sendTemplate,
  sendText,
} from './provider';
import type { WhatsAppChannel } from './channels';
import { MediaLinkError } from '@/lib/media/media-link-error';
import { MetaError } from './meta-api';
import { OpenWAError } from './openwa-api';
import { buildSendComponents } from './template-send-builder';
import { WhapiError } from './whapi-api';

const template = {
  id: 't1',
  name: 'promo_video',
  language: 'en',
  header_type: 'video',
  header_media_url: null,
  body_text: 'Hello {{1}}',
  buttons: [],
} as unknown as MessageTemplate;

function channel(provider: 'meta' | 'whapi'): WhatsAppChannel {
  return {
    provider,
    phoneNumberId: 'pn-1',
    accessToken: 'tok',
  } as unknown as WhatsAppChannel;
}

describe('sendTemplate', () => {
  beforeEach(() => {
    metaSend.mockReset().mockResolvedValue({ messageId: 'wamid.1' });
    whapiSend.mockReset().mockResolvedValue({ messageId: 'whapi.1' });
  });

  it('forwards headerMediaUrl to Meta inside messageParams', async () => {
    // Regression: the Meta branch used to pass only `messageParams`
    // (which no caller sets) and drop `headerMediaUrl`, so a video
    // template synced from Meta — no header_media_url on the row —
    // failed every send with "requires a media link or id".
    await sendTemplate({
      channel: channel('meta'),
      to: '+14155550123',
      template,
      bodyParams: ['Jane'],
      headerMediaUrl: 'https://cdn.example.com/promo.mp4',
    });

    expect(metaSend).toHaveBeenCalledTimes(1);
    expect(metaSend.mock.calls[0][0]).toMatchObject({
      phoneNumberId: 'pn-1',
      accessToken: 'tok',
      to: '+14155550123',
      templateName: 'promo_video',
      language: 'en',
      params: ['Jane'],
      messageParams: { headerMediaUrl: 'https://cdn.example.com/promo.mp4' },
    });
  });

  it('keeps an explicit messageParams.headerMediaUrl over the top-level one', async () => {
    await sendTemplate({
      channel: channel('meta'),
      to: '+14155550123',
      template,
      headerMediaUrl: 'https://cdn.example.com/fallback.mp4',
      messageParams: { headerMediaUrl: 'https://cdn.example.com/explicit.mp4' },
    });

    expect(metaSend.mock.calls[0][0].messageParams).toEqual({
      headerMediaUrl: 'https://cdn.example.com/explicit.mp4',
    });
  });

  it('sends an empty messageParams when no override is given', async () => {
    await sendTemplate({
      channel: channel('meta'),
      to: '+14155550123',
      template,
    });

    expect(metaSend.mock.calls[0][0].messageParams).toEqual({});
  });

  it("gives Whapi the header's value and the stored picture", async () => {
    await sendTemplate({
      channel: channel('whapi'),
      to: '+14155550123',
      template: {
        ...template,
        header_type: 'text',
        header_content: 'Re {{1}}',
      } as MessageTemplate,
      messageParams: { headerText: 'TC-1' },
    });
    expect(whapiSend.mock.calls[0][0].template.header_content).toBe('Re TC-1');

    await sendTemplate({
      channel: channel('whapi'),
      to: '+14155550123',
      template: {
        ...template,
        header_type: 'image',
        header_media_url: 'https://cdn.example.com/a.png',
      } as MessageTemplate,
    });
    expect(whapiSend.mock.calls[1][0].template.header_content).toBe(
      'https://cdn.example.com/a.png'
    );
  });

  it('forwards headerMediaUrl to Whapi unchanged', async () => {
    await sendTemplate({
      channel: channel('whapi'),
      to: '+14155550123',
      template,
      bodyParams: ['Jane'],
      headerMediaUrl: 'https://cdn.example.com/promo.mp4',
    });

    expect(metaSend).not.toHaveBeenCalled();
    expect(whapiSend.mock.calls[0][0]).toMatchObject({
      token: 'tok',
      headerMediaUrl: 'https://cdn.example.com/promo.mp4',
      bodyParams: ['Jane'],
    });
  });
});

describe('fetchInboundMessage', () => {
  beforeEach(() => {
    whapiGetMessage.mockReset();
  });
  // The poison is shared by the whole file: never leave it on.
  afterEach(() => {
    gate.poisoned.whapi = false;
    gate.poisoned.meta = false;
  });

  it('asks Whapi for the message and normalises it like a webhook delivery', async () => {
    whapiGetMessage.mockResolvedValue({
      id: 'A1b2C3d4-E5f6G7',
      from_me: false,
      type: 'document',
      chat_id: '971500000001@s.whatsapp.net',
      from: '971500000001',
      timestamp: 1796741400,
      document: {
        id: 'pdf-1',
        mime_type: 'application/pdf',
        file_size: 4096,
        file_name: 'statement.pdf',
      },
      context: { forwarded: true },
    });

    const message = await fetchInboundMessage({
      channel: channel('whapi'),
      messageId: 'A1b2C3d4-E5f6G7',
    });

    expect(whapiGetMessage).toHaveBeenCalledWith({
      token: 'tok',
      messageId: 'A1b2C3d4-E5f6G7',
    });
    expect(message).toMatchObject({
      id: 'A1b2C3d4-E5f6G7',
      type: 'document',
      fromMe: false,
      media: {
        id: 'pdf-1',
        link: null,
        mimeType: 'application/pdf',
        fileSize: 4096,
        filename: 'statement.pdf',
      },
    });
  });

  it.each([null, 'gone', 42])(
    'answers null when Whapi has no message to give (%s)',
    async (answer) => {
      whapiGetMessage.mockResolvedValue(answer);
      await expect(
        fetchInboundMessage({ channel: channel('whapi'), messageId: 'x' })
      ).resolves.toBeNull();
    }
  );

  it('passes a gateway failure on to the caller', async () => {
    whapiGetMessage.mockRejectedValue(new WhapiError('Invalid token', 401));
    await expect(
      fetchInboundMessage({ channel: channel('whapi'), messageId: 'x' })
    ).rejects.toThrow('Invalid token');
  });

  it.each(['meta', 'openwa'] as const)(
    'has nothing to ask a %s number, and reaches no other gateway',
    async (provider) => {
      gate.poisoned.whapi = true;
      gate.poisoned.meta = true;
      await expect(
        fetchInboundMessage({
          channel: { ...channel('meta'), provider } as WhatsAppChannel,
          messageId: 'x',
        })
      ).resolves.toBeNull();
      expect(whapiGetMessage).not.toHaveBeenCalled();
    }
  );
});

describe('isChannelLevelFailure', () => {
  it('is true for the Whapi failures that break every send on the number', () => {
    expect(isChannelLevelFailure(new WhapiError('Unauthorized', 401))).toBe(
      true
    );
    expect(isChannelLevelFailure(new WhapiError('Forbidden', 403))).toBe(true);
    expect(
      isChannelLevelFailure(new WhapiError('Service not found', 404))
    ).toBe(true);
    expect(isChannelLevelFailure(new WhapiError('Payment required', 402))).toBe(
      true
    );
  });

  it('is true for a Meta auth failure', () => {
    expect(isChannelLevelFailure(new MetaError('expired', 401, 190))).toBe(
      true
    );
    expect(isChannelLevelFailure(new MetaError('oauth', 400, 190))).toBe(true);
  });

  it('is false for failures that belong to one recipient or one moment', () => {
    // A bad recipient, a closed 24h window, a rate limit, a gateway blip:
    // the next recipient may well succeed.
    expect(isChannelLevelFailure(new WhapiError('bad to', 400))).toBe(false);
    expect(isChannelLevelFailure(new WhapiError('timeout', 503))).toBe(false);
    expect(isChannelLevelFailure(new MetaError('window', 400, 131047))).toBe(
      false
    );
    expect(isChannelLevelFailure(new MetaError('slow down', 429, 4))).toBe(
      false
    );
    expect(isChannelLevelFailure(new Error('boom'))).toBe(false);
    expect(isChannelLevelFailure('nope')).toBe(false);
    expect(isChannelLevelFailure(null)).toBe(false);
  });
});

describe('isDefiniteSendRefusal', () => {
  it('is true for a gateway 4xx refusal: nothing went out', () => {
    for (const status of [400, 401, 402, 403, 404, 409, 429]) {
      expect(isDefiniteSendRefusal(new WhapiError('refused', status))).toBe(
        true
      );
    }
    expect(isDefiniteSendRefusal(new MetaError('window', 400, 131047))).toBe(
      true
    );
    expect(isDefiniteSendRefusal(new MetaError('expired', 401, 190))).toBe(
      true
    );
    // The Whapi client's own pre-request check.
    expect(
      isDefiniteSendRefusal(
        new WhapiError('sendMediaMessage requires a link.', 400)
      )
    ).toBe(true);
  });

  it('is false when the gateway may already have sent it', () => {
    // whapiRequest's network error or timeout.
    expect(
      isDefiniteSendRefusal(
        new WhapiError('Whapi request failed: The operation timed out.', 503)
      )
    ).toBe(false);
    // readSentMessageId: accepted, so certainly sent, but no id back.
    expect(
      isDefiniteSendRefusal(
        new WhapiError(
          'Whapi accepted the text message but returned no message id.',
          502
        )
      )
    ).toBe(false);
    // metaFetch's timeout.
    expect(
      isDefiniteSendRefusal(
        new MetaError('Meta Graph API did not respond within 30000ms.', 504)
      )
    ).toBe(false);
    expect(isDefiniteSendRefusal(new MetaError('oops', 500, 131000))).toBe(
      false
    );
    expect(isDefiniteSendRefusal(new WhapiError('timeout', 408))).toBe(false);
  });

  it("is true for the template builder's own checks, made before a request", () => {
    const template = { body_text: 'Hi {{1}}', buttons: [] };
    let thrown: unknown;
    try {
      buildSendComponents(template as unknown as MessageTemplate, {
        body: [' '],
      });
    } catch (err) {
      thrown = err;
    }
    expect(isDefiniteSendRefusal(thrown)).toBe(true);
  });

  describe('a connection that never opened, on every gateway', () => {
    const socket = (code: string, syscall?: string) =>
      Object.assign(new Error(code), { code, syscall });
    const fetchFailed = (cause: Error) =>
      new TypeError('fetch failed', { cause });
    // What each client throws when fetch rejects with `cause`.
    const thrownBy = (cause: Error): Error[] => [
      fetchFailed(cause),
      Object.assign(new WhapiError('Whapi request failed', 503), {
        cause: fetchFailed(cause),
      }),
      Object.assign(new OpenWAError('OpenWA request failed', 503), {
        cause: fetchFailed(cause),
      }),
    ];

    it.each([
      ['ENOTFOUND', 'getaddrinfo'],
      ['EAI_AGAIN', 'getaddrinfo'],
      ['ECONNREFUSED', 'connect'],
      ['EHOSTUNREACH', 'connect'],
      ['ENETUNREACH', 'connect'],
      ['ETIMEDOUT', 'connect'],
      ['UND_ERR_CONNECT_TIMEOUT', undefined],
      ['CERT_HAS_EXPIRED', undefined],
      ['DEPTH_ZERO_SELF_SIGNED_CERT', undefined],
      ['SELF_SIGNED_CERT_IN_CHAIN', undefined],
      ['UNABLE_TO_VERIFY_LEAF_SIGNATURE', undefined],
      ['ERR_TLS_CERT_ALTNAME_INVALID', undefined],
    ])('%s (%s) sent nothing', (code, syscall) => {
      for (const err of thrownBy(socket(code, syscall))) {
        expect(isDefiniteSendRefusal(err), err.message).toBe(true);
      }
    });

    it.each([
      ['ECONNRESET', 'read'],
      ['EPIPE', 'write'],
      ['UND_ERR_SOCKET', undefined],
      ['UND_ERR_HEADERS_TIMEOUT', undefined],
      // A route lost under an open connection is reported by the read.
      ['EHOSTUNREACH', 'read'],
      ['ENETUNREACH', 'write'],
      ['ETIMEDOUT', 'read'],
    ])('%s (%s) may have been sent', (code, syscall) => {
      for (const err of thrownBy(socket(code, syscall))) {
        expect(isDefiniteSendRefusal(err), err.message).toBe(false);
      }
    });

    it('needs every address tried to have refused', () => {
      const many = (...causes: Error[]) =>
        fetchFailed(new AggregateError(causes));
      const refused = socket('ECONNREFUSED', 'connect');
      expect(
        isDefiniteSendRefusal(many(refused, socket('ENETUNREACH', 'connect')))
      ).toBe(true);
      expect(
        isDefiniteSendRefusal(many(refused, socket('ECONNRESET', 'read')))
      ).toBe(false);
    });

    it('holds for a real fetch to a closed port', async () => {
      const { createServer } = await import('node:net');
      const server = createServer();
      await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
      const { port } = server.address() as { port: number };
      await new Promise((done) => server.close(done));
      const err = await fetch(`http://127.0.0.1:${port}/`, {
        method: 'POST',
        body: 'x',
      }).catch((e: unknown) => e);
      expect(isDefiniteSendRefusal(err)).toBe(true);
    });
  });

  it('is false for anything that is not a gateway answer', () => {
    // A 2xx whose body is not JSON makes `response.json()` throw.
    expect(
      isDefiniteSendRefusal(new SyntaxError('Unexpected token < in JSON'))
    ).toBe(false);
    expect(isDefiniteSendRefusal(new TypeError('fetch failed'))).toBe(false);
    expect(isDefiniteSendRefusal(new Error('boom'))).toBe(false);
    // Duck-typed look-alikes do not count: only the gateway classes do.
    expect(isDefiniteSendRefusal({ status: 400 })).toBe(false);
    expect(isDefiniteSendRefusal(null)).toBe(false);
  });
});

function whapiChannel(wabaId: string | null = '971500001234'): WhatsAppChannel {
  return {
    id: 'cfg-1',
    accountId: 'acct-1',
    provider: 'whapi',
    label: null,
    phoneNumberId: 'NIGHTW-JJC9J',
    wabaId,
    accessToken: 'tok',
    appSecret: null,
    isPrimary: true,
    mirrorInboundMedia: true,
    status: 'connected',
    isPersonal: false,
    personalUserId: null,
  };
}

function health(status: string, phone: string | null = null) {
  return {
    status,
    statusCode: 1,
    authorized: status === 'AUTH',
    phone,
    displayName: null,
    version: null,
    uptime: null,
  };
}

describe('probeChannel', () => {
  // A block body: returning the mock would make vitest call it as a
  // teardown hook.
  beforeEach(() => {
    getChannelInfo.mockReset();
  });

  it('reads Whapi /health without waking the channel, on a short deadline', async () => {
    getChannelInfo.mockResolvedValue({
      ...health('LAUNCH'),
      reason: 'bad proxy',
    });
    await expect(probeChannel(whapiChannel())).resolves.toEqual({
      status: 'LAUNCH',
      authorized: false,
      phone: null,
      reason: 'bad proxy',
    });
    expect(getChannelInfo).toHaveBeenCalledWith({
      token: 'tok',
      wakeup: false,
      timeoutMs: 5000,
    });
  });

  it('has nothing to probe on a Meta number', async () => {
    await expect(probeChannel(channel('meta'))).resolves.toBeNull();
    expect(getChannelInfo).not.toHaveBeenCalled();
  });

  it('plumbs the deadline down to the request', async () => {
    const actual =
      await vi.importActual<typeof import('./whapi-api')>('./whapi-api');
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({ status: { code: 4, text: 'AUTH' } }),
      }))
    );
    try {
      await actual.getChannelInfo({
        token: 't',
        wakeup: false,
        timeoutMs: 5000,
      });
      expect(timeout).toHaveBeenLastCalledWith(5000);
      await actual.getChannelInfo({ token: 't' });
      // Unchanged default for every other caller.
      expect(timeout).toHaveBeenLastCalledWith(30_000);
    } finally {
      timeout.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});

describe('describeSendFailure — Whapi 401/403', () => {
  it('does not claim the token is bad, and shows no code', () => {
    for (const status of [401, 403]) {
      const text = describeSendFailure(
        new WhapiError('Channel not auth', status)
      );
      expect(text).not.toMatch(/HTTP|40[13]|Channel not auth/);
      expect(text).toMatch(/Usually its phone was logged out/);
      expect(text).toMatch(/Settings → WhatsApp → Numbers/);
      expect(text).not.toMatch(/invalid or revoked/);
    }
  });
});

describe('describeSendFailure — Meta #131008', () => {
  it('names a blank template value and the fallback that fixes it', () => {
    const error = new MetaError(
      '(#131008) Required parameter is missing',
      400,
      131008
    );
    expect(error.isMissingParameter).toBe(true);
    const text = describeSendFailure(error);
    expect(text).toMatch(/missing or blank \(#131008\)/);
    expect(text).toMatch(/Meta rejects blank template values/);
    expect(text).not.toMatch(/broadcast|Personalize/i);
  });

  it('leaves other Meta codes alone', () => {
    const error = new MetaError('Something else', 400, 100);
    expect(error.isMissingParameter).toBe(false);
    expect(describeSendFailure(error)).toBe('Something else');
  });
});

/** The wording alone; `numberDown` has its own tests below. */
const explain = async (...args: Parameters<typeof explainSendFailure>) =>
  (await explainSendFailure(...args)).message;

describe('explainSendFailure', () => {
  beforeEach(() => {
    getChannelInfo.mockReset();
  });

  it('names a logged-out phone, who fixes it, and warns off a token re-save', async () => {
    getChannelInfo.mockResolvedValue(health('QR'));
    const text = await explain(
      new WhapiError('Unauthorized', 401),
      whapiChannel()
    );
    expect(text).toMatch(/is logged out of WhatsApp/);
    expect(text).toContain('whoever holds +971500001234');
    expect(text).toContain('panel.whapi.cloud');
    expect(text).toMatch(/Do not re-save the token/);
  });

  it('still reads when the row has no display number', async () => {
    getChannelInfo.mockResolvedValue(health('QR'));
    const text = await explain(
      new WhapiError('Unauthorized', 403),
      whapiChannel(null)
    );
    expect(text).toContain('whoever holds this number');
  });

  it('words a transitional state as such, not as a logout', async () => {
    // A channel starting or syncing after a re-pair also refuses sends.
    getChannelInfo.mockResolvedValue(health('LAUNCH'));
    const text = await explain(
      new WhapiError('Unauthorized', 401),
      whapiChannel()
    );
    expect(text).toMatch(/not connected to WhatsApp \(status LAUNCH\)/);
    expect(text).toMatch(/starting up/);
    expect(text).not.toMatch(/logged out/);
  });

  it('names a block by WhatsApp, also while Whapi tries to start the channel', async () => {
    const said = async () => {
      const text = await explain(
        new WhapiError('Unauthorized', 401),
        whapiChannel()
      );
      expect(text).toMatch(/WhatsApp has blocked this number/);
      expect(text).not.toMatch(/restart|scan|starting/i);
    };
    getChannelInfo.mockResolvedValue({ ...health('ERROR'), reason: 'banned' });
    await said();
    getChannelInfo.mockResolvedValue(health('LAUNCH'));
    await said();
    getChannelInfo.mockRejectedValue(new WhapiError('timeout', 503));
    await said();
    // What Whapi says now comes first.
    getChannelInfo.mockRejectedValue(new WhapiError('Payment Required', 402));
    expect(
      await explain(new WhapiError('Unauthorized', 401), whapiChannel())
    ).toMatch(/subscription has lapsed/);
    // The next clear word ends it.
    getChannelInfo.mockResolvedValue(health('QR'));
    expect(
      await explain(new WhapiError('Unauthorized', 401), whapiChannel())
    ).toMatch(/logged out of WhatsApp/);
  });

  it('says so when the number reports connected but the send was refused', async () => {
    getChannelInfo.mockResolvedValue(health('AUTH', '971500001234'));
    const text = await explain(
      new WhapiError('Forbidden for this chat', 403),
      whapiChannel()
    );
    expect(text).toBe(
      'WhatsApp did not take this message, although the number is connected. Try again in a minute.'
    );
  });

  it('calls the token revoked only when the probe itself is refused', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const status of [401, 403, 404]) {
      getChannelInfo.mockRejectedValueOnce(new WhapiError('nope', status));
      const text = await explain(
        new WhapiError('Unauthorized', 401),
        whapiChannel()
      );
      expect(text).toMatch(/no longer accepts the token/);
      expect(text).not.toMatch(/HTTP|\d{3}\)/);
      // The code that decided it is in the log.
      expect(log.mock.lastCall?.[1]).toEqual({ status, message: 'nope' });
    }
    log.mockRestore();
  });

  it('falls back to the neutral wording when the probe cannot answer', async () => {
    getChannelInfo.mockRejectedValue(
      new WhapiError('Whapi request failed: timeout', 503)
    );
    const text = await explain(
      new WhapiError('Unauthorized', 401),
      whapiChannel()
    );
    expect(text).toBe(describeSendFailure(new WhapiError('Unauthorized', 401)));
  });

  it('does not probe for failures the error already explains', async () => {
    await explain(new WhapiError('bad to', 400), whapiChannel());
    await explain(new WhapiError('lapsed', 402), whapiChannel());
    await explain(new MetaError('expired', 401, 190), channel('meta'));
    expect(getChannelInfo).not.toHaveBeenCalled();
    await expect(
      explain(new WhapiError('lapsed', 402), whapiChannel())
    ).resolves.toMatch(/subscription has lapsed/);
  });
});

// ============================================================
// OpenWA
// ============================================================

function openwaChannel(): WhatsAppChannel {
  return {
    id: 'cfg-ow',
    accountId: 'acct-1',
    provider: 'openwa',
    label: null,
    phoneNumberId: 'sess-1',
    wabaId: '971501234567',
    accessToken: 'owa-key',
    appSecret: null,
    isPrimary: false,
    mirrorInboundMedia: true,
    status: 'connected',
    isPersonal: false,
    personalUserId: null,
  };
}

const owaCreds = { apiKey: 'owa-key', sessionId: 'sess-1' };

function owaSession(status: string, phone: string | null = null) {
  return { id: 'sess-1', status, phone, pushName: null, restriction: null };
}

function resetOpenwa() {
  for (const fn of Object.values(openwaMock)) fn.mockReset();
  for (const fn of [
    openwaMock.sendTextMessage,
    openwaMock.sendMediaMessage,
    openwaMock.sendTemplateMessage,
    openwaMock.sendInteractiveButtons,
    openwaMock.sendInteractiveList,
    openwaMock.sendReactionMessage,
  ]) {
    fn.mockResolvedValue({ messageId: 'owa.1' });
  }
  openwaMock.getMediaUrl.mockReturnValue({
    url: 'http://openwa.local/api/sessions/sess-1/messages/c/m/media',
    mimeType: 'application/octet-stream',
    fileSize: null,
  });
  openwaMock.downloadMedia.mockResolvedValue({
    buffer: Buffer.from('x'),
    contentType: 'image/jpeg',
  });
  openwaMock.getContactProfilePicture.mockResolvedValue(
    'https://pps.whatsapp.net/p.jpg'
  );
  openwaMock.getSession.mockResolvedValue(owaSession('ready', '971501234567'));
}

describe('OpenWA channels use the OpenWA client', () => {
  beforeEach(() => {
    resetOpenwa();
  });

  it('sendText', async () => {
    const res = await sendText({
      channel: openwaChannel(),
      to: '+971501111111',
      text: 'hi',
      quotedMessageId: 'q1',
    });
    expect(openwaMock.sendTextMessage).toHaveBeenCalledWith({
      ...owaCreds,
      to: '+971501111111',
      text: 'hi',
      quotedMessageId: 'q1',
    });
    expect(res).toEqual({ messageId: 'owa.1', provider: 'openwa' });
  });

  it("passes the caller's dedupe key to OpenWA as its idempotency key", async () => {
    await sendText({
      channel: openwaChannel(),
      to: '+971501111111',
      text: 'hi',
      idempotencyKey: 'v1:a:k:order-7',
    });
    expect(openwaMock.sendTextMessage).toHaveBeenCalledWith(
      expect.objectContaining({ idempotencyKey: 'v1:a:k:order-7' })
    );
  });

  it('never offers a retry on an OpenWA idempotency answer', () => {
    const answer = (status: number, code: string) =>
      new OpenWAError('refused', status, { code });
    expect(
      isDefiniteSendRefusal(answer(409, 'IDEMPOTENCY_OUTCOME_UNKNOWN'))
    ).toBe(false);
    expect(
      isDefiniteSendRefusal(answer(409, 'IDEMPOTENCY_KEY_IN_PROGRESS'))
    ).toBe(false);
    expect(isDefiniteSendRefusal(answer(422, 'IDEMPOTENCY_KEY_REUSED'))).toBe(
      false
    );
    expect(isDefiniteSendRefusal(answer(409, 'ENGINE_PAGE_RELOADING'))).toBe(
      true
    );
  });

  it('sendMedia passes the kind through (voice stays a voice note)', async () => {
    const res = await sendMedia({
      channel: openwaChannel(),
      to: '+971501111111',
      kind: 'voice',
      link: 'https://cdn.example.com/a.ogg',
      caption: 'c',
      filename: 'a.ogg',
    });
    expect(openwaMock.sendMediaMessage).toHaveBeenCalledWith({
      ...owaCreds,
      to: '+971501111111',
      kind: 'voice',
      link: 'https://cdn.example.com/a.ogg',
      caption: 'c',
      filename: 'a.ogg',
      quotedMessageId: undefined,
    });
    expect(res).toEqual({ messageId: 'owa.1', provider: 'openwa' });
  });

  it("sendTemplate fills a text header with the header's own value", async () => {
    await sendTemplate({
      channel: openwaChannel(),
      to: '+971501111111',
      template: {
        ...template,
        header_type: 'text',
        header_content: 'Re {{1}}',
      },
      bodyParams: ['Jane'],
      messageParams: { headerText: 'TC-1' },
    });
    expect(
      openwaMock.sendTemplateMessage.mock.calls.at(-1)![0].template
        .header_content
    ).toBe('Re TC-1');
  });

  it('sendTemplate renders the row locally, with no Meta messageParams', async () => {
    const res = await sendTemplate({
      channel: openwaChannel(),
      to: '+971501111111',
      template,
      bodyParams: ['Jane'],
      messageParams: { headerText: 'ignored' },
      headerMediaUrl: 'https://cdn.example.com/promo.mp4',
    });
    expect(openwaMock.sendTemplateMessage).toHaveBeenCalledWith({
      ...owaCreds,
      to: '+971501111111',
      template,
      bodyParams: ['Jane'],
      headerMediaUrl: 'https://cdn.example.com/promo.mp4',
      quotedMessageId: undefined,
    });
    expect(res).toEqual({ messageId: 'owa.1', provider: 'openwa' });
  });

  it('sendInteractiveButtons', async () => {
    const buttons = [{ id: 'y', title: 'Yes' }];
    const res = await sendInteractiveButtons({
      channel: openwaChannel(),
      to: '+971501111111',
      bodyText: 'Pick',
      footerText: 'f',
      buttons,
    });
    expect(openwaMock.sendInteractiveButtons).toHaveBeenCalledWith({
      ...owaCreds,
      to: '+971501111111',
      bodyText: 'Pick',
      headerText: undefined,
      footerText: 'f',
      buttons,
      quotedMessageId: undefined,
    });
    expect(res).toEqual({ messageId: 'owa.1', provider: 'openwa' });
  });

  it('sendInteractiveList', async () => {
    const sections = [{ title: 'S', rows: [{ id: 'r1', title: 'Row' }] }];
    const res = await sendInteractiveList({
      channel: openwaChannel(),
      to: '+971501111111',
      bodyText: 'Pick',
      buttonLabel: 'Open',
      sections,
    });
    expect(openwaMock.sendInteractiveList).toHaveBeenCalledWith({
      ...owaCreds,
      to: '+971501111111',
      bodyText: 'Pick',
      buttonLabel: 'Open',
      headerText: undefined,
      footerText: undefined,
      sections,
      quotedMessageId: undefined,
    });
    expect(res).toEqual({ messageId: 'owa.1', provider: 'openwa' });
  });

  it('sendReaction passes the chat, which OpenWA needs', async () => {
    const res = await sendReaction({
      channel: openwaChannel(),
      to: '+971501111111',
      targetMessageId: 'MSG1',
      emoji: '👍',
    });
    expect(openwaMock.sendReactionMessage).toHaveBeenCalledWith({
      ...owaCreds,
      to: '+971501111111',
      targetMessageId: 'MSG1',
      emoji: '👍',
    });
    expect(res).toEqual({ messageId: 'owa.1', provider: 'openwa' });
  });

  it('getMediaUrl addresses the session with the <chat>/<message> id', async () => {
    const res = await getMediaUrl({
      channel: openwaChannel(),
      mediaId: '971501111111@c.us/MSG1',
    });
    expect(openwaMock.getMediaUrl).toHaveBeenCalledWith({
      sessionId: 'sess-1',
      mediaId: '971501111111@c.us/MSG1',
    });
    expect(res.url).toContain('/sessions/sess-1/');
  });

  it('downloadMedia presents the session key', async () => {
    const res = await downloadMedia({
      channel: openwaChannel(),
      downloadUrl: 'http://openwa.local/x/media',
      maxBytes: 1024,
    });
    expect(openwaMock.downloadMedia).toHaveBeenCalledWith({
      ...owaCreds,
      downloadUrl: 'http://openwa.local/x/media',
      maxBytes: 1024,
    });
    expect(res.contentType).toBe('image/jpeg');
  });

  it('getContactProfilePicture asks OpenWA, and passes its null through', async () => {
    await expect(
      getContactProfilePicture(openwaChannel(), '971501111111')
    ).resolves.toBe('https://pps.whatsapp.net/p.jpg');
    expect(openwaMock.getContactProfilePicture).toHaveBeenCalledWith({
      ...owaCreds,
      contactId: '971501111111',
      timeoutMs: 10_000,
    });

    openwaMock.getContactProfilePicture.mockResolvedValue(null);
    await expect(
      getContactProfilePicture(openwaChannel(), '971501111111')
    ).resolves.toBeNull();
  });

  it("probeChannel reports OpenWA's own status word, verbatim", async () => {
    await expect(probeChannel(openwaChannel())).resolves.toEqual({
      status: 'ready',
      authorized: true,
      phone: '971501234567',
    });
    expect(openwaMock.getSession).toHaveBeenCalledWith({
      ...owaCreds,
      timeoutMs: 5_000,
    });

    openwaMock.getSession.mockResolvedValue(owaSession('qr_ready'));
    await expect(probeChannel(openwaChannel())).resolves.toEqual({
      status: 'qr_ready',
      authorized: false,
      phone: null,
    });
  });

  it('getNumberSafetyRating is null: OpenWA has no Safety Meter', async () => {
    await expect(getNumberSafetyRating(openwaChannel())).resolves.toBeNull();
  });
});

describe('an OpenWA channel never reaches the Whapi or Meta client', () => {
  beforeEach(() => {
    resetOpenwa();
    gate.poisoned.whapi = true;
    gate.poisoned.meta = true;
    return () => {
      gate.poisoned.whapi = false;
      gate.poisoned.meta = false;
    };
  });

  it('the poison is live (a Whapi channel does reach it)', async () => {
    await expect(
      sendText({ channel: whapiChannel(), to: '+1', text: 'x' })
    ).rejects.toThrow('whapi.sendTextMessage was called');
  });

  it('every send, media, profile, probe and safety function', async () => {
    const ch = openwaChannel();
    const to = '+971501111111';
    const calls: Array<[string, () => Promise<unknown>]> = [
      ['sendText', () => sendText({ channel: ch, to, text: 'x' })],
      [
        'sendMedia',
        () =>
          sendMedia({ channel: ch, to, kind: 'image', link: 'https://x/y' }),
      ],
      ['sendTemplate', () => sendTemplate({ channel: ch, to, template })],
      [
        'sendInteractiveButtons',
        () =>
          sendInteractiveButtons({
            channel: ch,
            to,
            bodyText: 'b',
            buttons: [{ id: 'a', title: 'A' }],
          }),
      ],
      [
        'sendInteractiveList',
        () =>
          sendInteractiveList({
            channel: ch,
            to,
            bodyText: 'b',
            buttonLabel: 'l',
            sections: [{ rows: [{ id: 'a', title: 'A' }] }],
          }),
      ],
      [
        'sendReaction',
        () =>
          sendReaction({ channel: ch, to, targetMessageId: 'm', emoji: '👍' }),
      ],
      ['getMediaUrl', () => getMediaUrl({ channel: ch, mediaId: 'c/m' })],
      [
        'downloadMedia',
        () =>
          downloadMedia({
            channel: ch,
            downloadUrl: 'http://x/media',
            maxBytes: 1024,
          }),
      ],
      ['getContactProfilePicture', () => getContactProfilePicture(ch, to)],
      ['probeChannel', () => probeChannel(ch)],
      ['getNumberSafetyRating', () => getNumberSafetyRating(ch)],
      [
        'explainSendFailure',
        () => explain(new OpenWAError('not ready', 409), ch),
      ],
    ];
    for (const [name, call] of calls) {
      await expect(call(), name).resolves.not.toThrow();
    }
  });
});

describe('OpenWA failure interpretation', () => {
  const unauthorized = new OpenWAError('Unauthorized', 401);
  const forbidden = new OpenWAError('Forbidden', 403);
  const sessionGone = new OpenWAError('Session not found', 404);
  const messageGone = new OpenWAError('Message not found', 404, {
    route: 'message',
  });
  const notReady = new OpenWAError('Engine not ready', 409);
  const paced = new OpenWAError('Daily limit', 429, {
    code: 'SEND_PACING_LIMITED',
    retryAfterSeconds: 1790,
  });
  const pacedNoHint = new OpenWAError('Daily limit', 429, {
    code: 'SEND_PACING_LIMITED',
  });
  const throttled = new OpenWAError('Too many requests', 429);
  const notSupported = new OpenWAError('Polls are not supported', 501);
  const unreachable = new OpenWAError('OpenWA request failed: timeout', 503);
  const noId = new OpenWAError('no message id', 502);

  it('isChannelLevelFailure: auth, a missing session and pacing stop the number', () => {
    expect(isChannelLevelFailure(unauthorized)).toBe(true);
    expect(isChannelLevelFailure(forbidden)).toBe(true);
    expect(isChannelLevelFailure(sessionGone)).toBe(true);
    expect(isChannelLevelFailure(paced)).toBe(true);

    expect(isChannelLevelFailure(messageGone)).toBe(false);
    expect(isChannelLevelFailure(notReady)).toBe(false);
    expect(isChannelLevelFailure(throttled)).toBe(false);
    expect(isChannelLevelFailure(notSupported)).toBe(false);
    expect(isChannelLevelFailure(unreachable)).toBe(false);
  });

  it('isDefiniteSendRefusal: a 4xx (409 included) certainly did not send', () => {
    for (const err of [unauthorized, sessionGone, notReady, paced]) {
      expect(isDefiniteSendRefusal(err), String(err.status)).toBe(true);
    }
    for (const err of [
      notSupported,
      unreachable,
      noId,
      new OpenWAError('Request timeout', 408),
    ]) {
      expect(isDefiniteSendRefusal(err), String(err.status)).toBe(false);
    }
  });

  it('describeSendFailure names the fix', () => {
    expect(describeSendFailure(unauthorized)).toBe(
      "OpenWA no longer accepts this number's key or the session was deleted; reconnect it in Settings → WhatsApp."
    );
    expect(describeSendFailure(sessionGone)).toBe(
      describeSendFailure(unauthorized)
    );
    expect(describeSendFailure(notReady)).toBe(
      'The OpenWA number is not connected to WhatsApp right now (starting, or logged out on the phone); an admin should check Settings → WhatsApp.'
    );
    expect(describeSendFailure(unreachable)).toBe(
      describeSendFailure(notReady)
    );
    expect(describeSendFailure(paced)).toBe(
      "OpenWA's sending limits for this number have been reached; retry in about 30 minutes."
    );
    expect(describeSendFailure(pacedNoHint)).toBe(
      "OpenWA's sending limits for this number have been reached; retry later."
    );
    expect(describeSendFailure(notSupported)).toMatch(
      /not available on OpenWA numbers: Polls are not supported/
    );
    expect(describeSendFailure(throttled)).toBe('Too many requests');
  });

  // Each engine's own words, as it sends them.
  it.each([
    'WhatsApp could not resolve the recipient 97140000000@c.us. Either the number is not on WhatsApp, or this session has no existing chat with it — message it once from the phone, then retry.',
    'WhatsApp reports recipient 97140000000@s.whatsapp.net is not registered',
  ])('says that a number is not on WhatsApp: %s', (text) => {
    const unknown = new OpenWAError(text, 400);
    expect(describeSendFailure(unknown)).toBe(
      'The number you are writing to does not seem to be on WhatsApp. Check it, or call the person.'
    );
    // Nothing went out, and the sending number itself is fine.
    expect(isDefiniteSendRefusal(unknown)).toBe(true);
    expect(isChannelLevelFailure(unknown)).toBe(false);
    expect(isRecipientNotOnWhatsApp(unknown)).toBe(true);
    expect(isRecipientNotOnWhatsApp(new OpenWAError(text, 500))).toBe(false);
    expect(describeSendFailure(new OpenWAError(text, 500))).toBe(text);
  });

  it('says that a quoted message is gone, not that the number is', () => {
    const gone = new OpenWAError('Message 3EB0ABC not found', 404);
    expect(describeSendFailure(gone)).toBe(
      "That message is no longer on this number's phone, so it cannot be quoted or reacted to. Write without quoting it."
    );
    expect(isDefiniteSendRefusal(gone)).toBe(true);
    expect(isChannelLevelFailure(gone)).toBe(false);
    expect(isChannelLevelFailure(sessionGone)).toBe(true);
  });

  it('spares the sender the words of a gateway that failed', () => {
    const read = (err: unknown) =>
      plainSendFailure(err, describeSendFailure(err));
    for (const err of [
      new OpenWAError('Internal server error', 500),
      new WhapiError('Whapi request failed: timeout', 503),
      new MetaError('Meta API error: 500', 500),
    ]) {
      expect(read(err)).toBe('WhatsApp gave no clear answer.');
    }
    expect(read(new WhapiError('Whapi API error: 400', 400))).toBe(
      'WhatsApp did not take this message.'
    );
    // Meta's own number for the error is for the log.
    expect(
      read(
        new MetaError('(#131030) Recipient not in allowed list', 400, 131030)
      )
    ).toBe('Recipient not in allowed list');
    expect(
      read(new MetaError('(#131008) Parameter is missing', 400, 131008))
    ).toMatch(/missing or blank — Meta rejects/);
    // What was put into words, and a refusal, stay as they are.
    for (const err of [unreachable, unauthorized, throttled]) {
      expect(read(err)).toBe(describeSendFailure(err));
    }
    expect(read(new Error('The link has expired.'))).toBe(
      'The link has expired.'
    );
  });
});

describe('explainSendFailure — OpenWA', () => {
  const notReady = () => new OpenWAError('Engine not ready', 409);

  beforeEach(() => {
    resetOpenwa();
  });

  it.each(['qr_ready', 'disconnected', 'failed'])(
    'a %s session is logged out: re-link with the QR',
    async (status) => {
      openwaMock.getSession.mockResolvedValue(owaSession(status));
      const text = await explain(notReady(), openwaChannel());
      expect(text).toMatch(/is logged out of WhatsApp/);
      expect(text).toMatch(
        /re-link it by scanning the QR in Settings → WhatsApp/
      );
    }
  );

  it.each(['initializing', 'authenticating'])(
    'a %s session is starting: retry in a minute',
    async (status) => {
      openwaMock.getSession.mockResolvedValue(owaSession(status));
      const text = await explain(notReady(), openwaChannel());
      expect(text).toMatch(/still starting up/);
      expect(text).toMatch(/Retry in a minute/);
    }
  );

  it('probes an auth failure too, once', async () => {
    openwaMock.getSession.mockResolvedValue(owaSession('disconnected'));
    await explain(new OpenWAError('Unauthorized', 401), openwaChannel());
    expect(openwaMock.getSession).toHaveBeenCalledTimes(1);
  });

  it('falls back to describeSendFailure when the probe errors', async () => {
    openwaMock.getSession.mockRejectedValue(
      new OpenWAError('Unauthorized', 401)
    );
    const err = notReady();
    await expect(explain(err, openwaChannel())).resolves.toBe(
      describeSendFailure(err)
    );
  });

  it('does not probe for failures the error already explains', async () => {
    const paced = new OpenWAError('Daily limit', 429, {
      code: 'SEND_PACING_LIMITED',
    });
    await expect(explain(paced, openwaChannel())).resolves.toBe(
      describeSendFailure(paced)
    );
    await explain(new OpenWAError('nope', 501), openwaChannel());
    expect(openwaMock.getSession).not.toHaveBeenCalled();
  });
});

describe('explainSendFailure — is the number itself down', () => {
  const down = async (...args: Parameters<typeof explainSendFailure>) =>
    (await explainSendFailure(...args)).numberDown;
  const unauthorized = new WhapiError('Unauthorized', 401);
  const unreachable = new WhapiError('Whapi request failed: timeout', 503);
  const refusedConnection = Object.assign(new Error('fetch failed'), {
    cause: Object.assign(new Error('connect'), {
      code: 'ECONNREFUSED',
      syscall: 'connect',
    }),
  });

  beforeEach(() => {
    getChannelInfo.mockReset();
    resetOpenwa();
  });

  it.each(['QR', 'LAUNCH', 'ERROR', 'STOP'])(
    'a Whapi number that reports %s is',
    async (status) => {
      getChannelInfo.mockResolvedValue(health(status));
      expect(await down(unauthorized, whapiChannel())).toBe(true);
    }
  );

  it('a Whapi number that reports connected is not: the chat was refused', async () => {
    getChannelInfo.mockResolvedValue(health('AUTH'));
    expect(await down(unauthorized, whapiChannel())).toBe(false);
  });

  it('a refused token, a lapsed subscription and a deleted channel are', async () => {
    getChannelInfo.mockRejectedValue(new WhapiError('nope', 401));
    expect(await down(unauthorized, whapiChannel())).toBe(true);
    expect(await down(new WhapiError('lapsed', 402), whapiChannel())).toBe(
      true
    );
    expect(await down(new WhapiError('gone', 404), whapiChannel())).toBe(true);
  });

  it('when the gateway cannot say, the last health check decides', async () => {
    getChannelInfo.mockRejectedValue(unreachable);
    expect(await down(unauthorized, whapiChannel())).toBe(false);
    expect(
      await down(unauthorized, { ...whapiChannel(), status: 'disconnected' })
    ).toBe(true);
    openwaMock.getSession.mockRejectedValue(new OpenWAError('timeout', 503));
    const notReady = new OpenWAError('Engine not ready', 409);
    expect(await down(notReady, openwaChannel())).toBe(false);
    expect(
      await down(notReady, { ...openwaChannel(), status: 'disconnected' })
    ).toBe(true);
  });

  it('a gateway nothing can connect to is', async () => {
    expect(await down(refusedConnection, whapiChannel())).toBe(true);
    expect(await down(refusedConnection, openwaChannel())).toBe(true);
    expect(await down(refusedConnection, channel('meta'))).toBe(true);
  });

  it.each([
    ['qr_ready', true],
    ['initializing', true],
    ['action_required', true],
    ['ready', false],
  ])('an OpenWA session on %s: %s', async (status, expected) => {
    openwaMock.getSession.mockResolvedValue(owaSession(status));
    expect(
      await down(new OpenWAError('Engine not ready', 409), openwaChannel())
    ).toBe(expected);
  });

  it('a Meta number with a refused token or a locked account is', async () => {
    const meta = channel('meta');
    expect(await down(new MetaError('expired', 401, 190), meta)).toBe(true);
    expect(await down(new MetaError('locked', 400, 131031), meta)).toBe(true);
    expect(await down(new MetaError('window', 400, 131047), meta)).toBe(false);
  });

  it('a sending limit, a bad recipient and our own file storage are not', async () => {
    const paced = new OpenWAError('Daily limit', 429, {
      code: 'SEND_PACING_LIMITED',
    });
    expect(await down(paced, openwaChannel())).toBe(false);
    expect(await down(new WhapiError('bad to', 400), whapiChannel())).toBe(
      false
    );
    expect(await down(new MediaLinkError('unavailable'), whapiChannel())).toBe(
      false
    );
  });
});
