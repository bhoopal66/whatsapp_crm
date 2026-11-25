import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { classifySendFailure } from '@/lib/hr/automsg/failure';
import { MediaLinkError } from '@/lib/media/media-link-error';
import { mediaLinkRefusal } from '@/lib/media/media-link-refusal';
import { parseOwnObjectUrl } from '@/lib/media/own-object';
import {
  clearSignedUrlCache,
  signedObjectUrl,
} from '@/lib/media/own-object-server';
import type { MessageTemplate } from '@/types';

import type { WhatsAppChannel, WhatsAppProvider } from './channels';
import { sendGroupMedia } from './groups';
import { assertGatewayFetchableUrl } from './openwa-api';
import {
  describeSendFailure,
  isChannelLevelFailure,
  isDefiniteSendRefusal,
  sendMedia,
  sendTemplate,
} from './provider';
import {
  isAcceptableMediaUrl,
  validateSendMessageParams,
} from './send-message';

vi.mock('@/lib/webhooks/ssrf', async (orig) => ({
  ...(await orig<typeof import('@/lib/webhooks/ssrf')>()),
  isDeliverableUrl: vi.fn(async () => true),
}));

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const INTERNAL = 'http://localhost:8000';
const PUBLIC = 'https://crm.example.com/supabase';
const own = (account = ACCOUNT, name = 'a.pdf') =>
  `https://old-tunnel.example/storage/v1/object/public/chat-media/account-${account}/${name}`;
const SIGNED = `${PUBLIC}/storage/v1/object/sign/chat-media/account-${ACCOUNT}/a.pdf?token=tok.en`;
const EXTERNAL = 'https://cdn.example.com/a.pdf';

let sign: () => Response | Promise<Response>;
let signCalls: { url: string; body: unknown }[];
let gatewayCalls: { url: string; body: string }[];

const signedAnswer = () =>
  Response.json({ signedURL: '/object/sign/x?token=tok.en' });

beforeEach(() => {
  clearSignedUrlCache();
  vi.stubEnv('SUPABASE_INTERNAL_URL', INTERNAL);
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', PUBLIC);
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'service-key');
  vi.stubEnv('OPENWA_URL', 'http://127.0.0.1:2785');
  sign = signedAnswer;
  signCalls = [];
  gatewayCalls = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith(`${INTERNAL}/storage/v1/object/sign/`)) {
        signCalls.push({ url, body: JSON.parse(String(init?.body)) });
        return sign();
      }
      gatewayCalls.push({ url, body: String(init?.body) });
      return Response.json({
        sent: true,
        message: { id: 'm1' },
        messages: [{ id: 'm1' }],
        messageId: 'm1',
      });
    })
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

function channel(provider: WhatsAppProvider): WhatsAppChannel {
  return {
    id: 'cfg-1',
    accountId: ACCOUNT,
    provider,
    label: null,
    phoneNumberId: 'pn-1',
    wabaId: '971500001234',
    accessToken: 'tok',
    appSecret: null,
    isPrimary: true,
    mirrorInboundMedia: true,
    status: 'connected',
    isPersonal: false,
    personalUserId: null,
  };
}

const template = (over: Partial<MessageTemplate> = {}) =>
  ({
    id: 't1',
    name: 'promo',
    language: 'en',
    body_text: 'Hello',
    header_type: 'document',
    status: 'APPROVED',
    ...over,
  }) as MessageTemplate;

const ref = (url: string) => parseOwnObjectUrl(url)!;
const PROVIDERS: WhatsAppProvider[] = ['whapi', 'meta', 'openwa'];

describe('signedObjectUrl', () => {
  it('signs for six hours on the internal origin, once, for callers at once', async () => {
    const urls = await Promise.all(
      [1, 2, 3].map(() => signedObjectUrl(ref(own()), { accountId: ACCOUNT }))
    );
    expect(new Set(urls)).toEqual(new Set([SIGNED]));
    expect(signCalls).toEqual([
      {
        url: `${INTERNAL}/storage/v1/object/sign/chat-media/account-${ACCOUNT}/a.pdf`,
        body: { expiresIn: 21600 },
      },
    ]);
  });

  it('signs again after an hour, and never caches a failure', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    sign = () => new Response('oops', { status: 500 });
    await expect(
      signedObjectUrl(ref(own()), { accountId: ACCOUNT })
    ).rejects.toMatchObject({ reason: 'unavailable' });
    sign = signedAnswer;
    await signedObjectUrl(ref(own()), { accountId: ACCOUNT });
    vi.advanceTimersByTime(59 * 60_000);
    await signedObjectUrl(ref(own()), { accountId: ACCOUNT });
    expect(signCalls).toHaveLength(2);
    vi.advanceTimersByTime(2 * 60_000);
    await signedObjectUrl(ref(own()), { accountId: ACCOUNT });
    expect(signCalls).toHaveLength(3);
  });

  it('leaves a legal reserved character as Storage signs it', async () => {
    const url = await signedObjectUrl(ref(own(ACCOUNT, 'a%2Bb%20c.pdf')), {
      accountId: ACCOUNT,
    });
    expect(signCalls[0].url).toMatch(/\/a\+b%20c\.pdf$/);
    expect(url).toContain('/a%2Bb%20c.pdf?token=');
  });

  it("never signs another account's object", async () => {
    await expect(
      signedObjectUrl(ref(own(OTHER)), { accountId: ACCOUNT })
    ).rejects.toMatchObject({ reason: 'other_account' });
    expect(signCalls).toHaveLength(0);
  });

  it('tells a missing object from Storage not answering', async () => {
    const reason = () =>
      signedObjectUrl(ref(own()), { accountId: ACCOUNT }).catch(
        (e: MediaLinkError) => e.reason
      );
    sign = () => Response.json({ statusCode: '404' }, { status: 400 });
    expect(await reason()).toBe('missing');
    sign = () => Response.json({ statusCode: '403' }, { status: 400 });
    expect(await reason()).toBe('unavailable');
    sign = () => Promise.reject(new TypeError('fetch failed'));
    expect(await reason()).toBe('unavailable');
  });
});

describe.each(PROVIDERS)('a send on %s', (provider) => {
  const media = (link: string) =>
    sendMedia({
      channel: channel(provider),
      to: '971500000001',
      kind: 'document',
      link,
    });

  it('gives the gateway a signed link for our own object', async () => {
    await media(own());
    expect(gatewayCalls).toHaveLength(1);
    expect(gatewayCalls[0].body).toContain(SIGNED);
    expect(gatewayCalls[0].body).not.toContain('/object/public/');
  });

  it('gives it an external link as it is', async () => {
    await media(EXTERNAL);
    expect(gatewayCalls[0].body).toContain(EXTERNAL);
    expect(signCalls).toHaveLength(0);
  });

  it('signs the header of a template, from the row or the send', async () => {
    const base = { channel: channel(provider), to: '971500000001' };
    await sendTemplate({
      ...base,
      template: template({ header_media_url: own() }),
    });
    await sendTemplate({
      ...base,
      template: template({ header_media_url: own(OTHER) }),
      headerMediaUrl: own(),
    });
    await sendTemplate({
      ...base,
      template: template(),
      messageParams: { headerMediaUrl: own() },
    });
    await sendTemplate({
      ...base,
      template: template({ header_media_url: EXTERNAL }),
    });
    expect(gatewayCalls.map((c) => c.body.includes(SIGNED))).toEqual([
      true,
      true,
      true,
      false,
    ]);
    expect(gatewayCalls[3].body).toContain(EXTERNAL);
  });

  it('sends nothing when the link cannot be signed', async () => {
    sign = () => new Response('', { status: 503 });
    const err = await media(own()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MediaLinkError);
    expect(isDefiniteSendRefusal(err)).toBe(true);
    expect(isChannelLevelFailure(err)).toBe(true);
    expect(classifySendFailure(err)).toMatchObject({ retryable: true });
    expect(describeSendFailure(err)).toMatch(/nothing was sent/);
    expect(gatewayCalls).toHaveLength(0);
  });

  it("sends neither another account's object nor a signed link of ours", async () => {
    for (const link of [own(OTHER), `${own(OTHER)}?download=x`, SIGNED]) {
      const err = await media(link).catch((e: unknown) => e);
      expect(err, link).toBeInstanceOf(MediaLinkError);
      expect(isDefiniteSendRefusal(err)).toBe(true);
      // About this file, not the number: its recipient fails, the rest go.
      expect(isChannelLevelFailure(err)).toBe(false);
    }
    expect(signCalls).toHaveLength(0);
    expect(gatewayCalls).toHaveLength(0);
  });
});

describe.each(['whapi', 'openwa'] as const)(
  'a group send on %s',
  (provider) => {
    const send = (link: string) =>
      sendGroupMedia({
        channel: channel(provider),
        groupId: '120363000000000000@g.us',
        kind: 'document',
        link,
      });

    it('signs our own object, passes an external link, sends nothing on failure', async () => {
      await send(own());
      await send(EXTERNAL);
      expect(gatewayCalls[0].body).toContain(SIGNED);
      expect(gatewayCalls[1].body).toContain(EXTERNAL);
      await expect(send(own(OTHER))).rejects.toBeInstanceOf(MediaLinkError);
      expect(gatewayCalls).toHaveLength(2);
    });
  }
);

describe('links a client gives', () => {
  it('refuses a signed link of our own storage, on any of its hosts', () => {
    for (const link of [
      SIGNED,
      SIGNED.replace(PUBLIC, 'https://old-tunnel.example'),
      SIGNED.replace('/sign/', '/%73ign/'),
      `${PUBLIC}/storage/v1/object/sign/case-files/x.pdf?token=t`,
    ]) {
      expect(mediaLinkRefusal(link, ACCOUNT), link).toMatch(/signed/);
      expect(isAcceptableMediaUrl(link, PUBLIC, ACCOUNT), link).toBe(false);
    }
    expect(
      mediaLinkRefusal(
        'https://theirs.supabase.co/storage/v1/object/sign/files/x?token=t',
        ACCOUNT
      )
    ).toBeNull();
  });

  it("refuses another account's object and takes our own and external ones", () => {
    expect(isAcceptableMediaUrl(own(OTHER), PUBLIC, ACCOUNT)).toBe(false);
    expect(isAcceptableMediaUrl(`${own(OTHER)}?v=x`, PUBLIC, ACCOUNT)).toBe(
      false
    );
    expect(isAcceptableMediaUrl(own(), PUBLIC, ACCOUNT)).toBe(true);
    expect(isAcceptableMediaUrl(EXTERNAL, PUBLIC, ACCOUNT)).toBe(true);
  });

  it('a send refuses both, in media_url and in a template header', () => {
    const base = { messageType: 'document', accountId: ACCOUNT };
    const text = { ...base, messageType: 'text', contentText: 'hi' };
    for (const link of [SIGNED, own(OTHER)]) {
      expect(() =>
        validateSendMessageParams({ ...base, mediaUrl: link })
      ).toThrow(/^media_url must not be/);
      expect(() =>
        validateSendMessageParams({
          ...text,
          templateMessageParams: { headerMediaUrl: link },
        })
      ).toThrow(/^headerMediaUrl must not be/);
    }
    expect(() =>
      validateSendMessageParams({ ...base, mediaUrl: own() })
    ).not.toThrow();
  });
});

describe('assertGatewayFetchableUrl', () => {
  it('passes our signed link, not one with an encoded dot or slash', async () => {
    const http = 'http://localhost:8000';
    const path = `/storage/v1/object/sign/chat-media/account-${ACCOUNT}`;
    const opts = { publicStorageBase: http };
    await assertGatewayFetchableUrl(`${http}${path}/a.pdf?token=t`, opts);
    await expect(
      assertGatewayFetchableUrl(`${http}${path}/%2e%2e%2fx?token=t`, opts)
    ).rejects.toThrow(/refused/);
  });
});
