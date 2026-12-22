import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { WhatsAppChannel } from '@/lib/whatsapp/channels';
import type { NormalizedInboundMessage } from '@/lib/whatsapp/inbound';

/**
 * Scope: how an inbound attachment's stored link is chosen
 * (`resolveInboundMediaUrl`) — which gateway client downloads the bytes
 * for the mirror, and what is stored when there is no mirrored copy.
 * The mirror itself is `mirror-inbound-media.test.ts`; the Whapi
 * end-to-end path is the Whapi route's test.
 */

const h = vi.hoisted(() => ({
  getMediaUrl: vi.fn(),
  downloadMedia: vi.fn(),
  mirrorInboundMedia: vi.fn(),
}));

vi.mock('@/lib/flows/admin-client', () => ({
  supabaseAdmin: () => ({ storage: { from: vi.fn() } }),
}));
vi.mock('@/lib/whatsapp/provider', () => ({
  getMediaUrl: h.getMediaUrl,
  downloadMedia: h.downloadMedia,
}));
vi.mock('@/lib/whatsapp/mirror-inbound-media', () => ({
  mirrorInboundMedia: h.mirrorInboundMedia,
  // The log names a media id by this key, never by the id itself.
  mirrorKey: (id: string) => `key(${id.length})`,
}));

import { resolveInboundMediaUrl } from './inbound-pipeline';

const GATEWAY_URL = 'http://127.0.0.1:2785/api/sessions/s1/media/abc';
const MIRRORED = 'https://db.example.com/storage/v1/object/public/x.jpg';

function channel(provider: WhatsAppChannel['provider']): WhatsAppChannel {
  return {
    id: 'cfg-1',
    accountId: 'acct-1',
    provider,
    label: null,
    phoneNumberId: 's1',
    wabaId: null,
    accessToken: 'tok-1',
    appSecret: null,
    isPrimary: true,
    mirrorInboundMedia: true,
    status: 'connected',
  } as WhatsAppChannel;
}

const message = {
  id: 'msg-1',
  type: 'image',
  timestamp: 1_700_000_000,
  media: { id: 'media-1', mimeType: 'image/jpeg' },
} as unknown as NormalizedInboundMessage;

beforeEach(() => {
  vi.clearAllMocks();
  h.getMediaUrl.mockResolvedValue({
    url: GATEWAY_URL,
    mimeType: 'image/jpeg',
    fileSize: 10,
  });
  h.downloadMedia.mockResolvedValue({
    buffer: Buffer.from('x'),
    contentType: 'image/jpeg',
  });
});

describe('resolveInboundMediaUrl', () => {
  it.each(['openwa', 'whapi', 'meta'] as const)(
    'mirrors a %s attachment through that channel’s own gateway client',
    async (provider) => {
      const ch = channel(provider);
      h.mirrorInboundMedia.mockImplementation(async (args) => {
        await args.download({ downloadUrl: args.downloadUrl, token: 'x' });
        return MIRRORED;
      });

      const url = await resolveInboundMediaUrl(message, ch, {
        accountId: 'acct-1',
      });

      expect(url).toBe(MIRRORED);
      expect(h.downloadMedia).toHaveBeenCalledWith({
        channel: ch,
        downloadUrl: GATEWAY_URL,
      });
    }
  );

  it('mirrors OpenWA media even when the account opted out', async () => {
    h.mirrorInboundMedia.mockResolvedValue(MIRRORED);

    const url = await resolveInboundMediaUrl(message, channel('openwa'), null);

    expect(url).toBe(MIRRORED);
    expect(h.mirrorInboundMedia).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: 'acct-1' })
    );
  });

  // The reader of missed messages (471) has stored the file already.
  it('keeps our own link of this account, and asks nobody for the file', async () => {
    const OURS =
      'https://db.example.com/storage/v1/object/public/chat-media/account-11111111-1111-4111-8111-111111111111/inbound/x.jpg';
    const media = { id: 'media-1', mimeType: 'image/jpeg', link: OURS };
    const ch = {
      ...channel('openwa'),
      accountId: '11111111-1111-4111-8111-111111111111',
    };
    const withFile = { ...message, media } as NormalizedInboundMessage;
    const mirror = { accountId: ch.accountId };

    expect(await resolveInboundMediaUrl(withFile, ch, mirror)).toBe(OURS);
    expect(h.mirrorInboundMedia).not.toHaveBeenCalled();

    // Another account's object is a link like any other.
    h.mirrorInboundMedia.mockResolvedValue(MIRRORED);
    const other = { ...ch, accountId: '22222222-2222-4222-8222-222222222222' };
    expect(await resolveInboundMediaUrl(withFile, other, mirror)).toBe(
      MIRRORED
    );
  });

  it('stores no link when an OpenWA mirror fails', async () => {
    h.mirrorInboundMedia.mockResolvedValue(null);

    await expect(
      resolveInboundMediaUrl(message, channel('openwa'), {
        accountId: 'acct-1',
      })
    ).resolves.toBeNull();
  });

  // A file found by its media id alone has a link only the number's
  // token opens (Meta's dies within minutes; Whapi's is the gate's own
  // media endpoint): the bubble gets our proxy, which asks again each time.
  const FALLBACK = ['whapi', 'meta'] as const;
  const PROXY = '/api/whatsapp/media/media-1';

  it.each(FALLBACK)(
    'when the mirror fails, a %s attachment found by its id gets our proxy',
    async (provider) => {
      h.mirrorInboundMedia.mockResolvedValue(null);
      await expect(
        resolveInboundMediaUrl(message, channel(provider), {
          accountId: 'acct-1',
        })
      ).resolves.toBe(PROXY);
    }
  );

  it.each(FALLBACK)(
    'does not mirror %s media for an opted-out account',
    async (provider) => {
      await expect(
        resolveInboundMediaUrl(message, channel(provider), null)
      ).resolves.toBe(PROXY);
      expect(h.mirrorInboundMedia).not.toHaveBeenCalled();
    }
  );

  // Auto-download: the link is in Whapi's file store and needs no token.
  it('keeps the link Whapi put on the message when no copy is made', async () => {
    const link = 'https://s3.example.com/whapi/file.pdf';
    const withLink = {
      ...message,
      media: { id: 'media-1', mimeType: 'application/pdf', link },
    } as unknown as NormalizedInboundMessage;
    h.mirrorInboundMedia.mockResolvedValue(null);

    await expect(
      resolveInboundMediaUrl(withLink, channel('whapi'), {
        accountId: 'acct-1',
      })
    ).resolves.toBe(link);
    await expect(
      resolveInboundMediaUrl(withLink, channel('whapi'), null)
    ).resolves.toBe(link);
    // The link is the file: the media id is never looked up.
    expect(h.getMediaUrl).not.toHaveBeenCalled();
  });

  it('stores nothing, and says why, when the gateway has no file for the id', async () => {
    h.getMediaUrl.mockRejectedValue(new Error('specified media not found'));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(
      resolveInboundMediaUrl(message, channel('whapi'), {
        accountId: 'acct-1',
      })
    ).resolves.toBeNull();
    expect(log).toHaveBeenCalledWith(
      '[inbound] could not resolve media key(7):',
      'specified media not found'
    );
    expect(h.mirrorInboundMedia).not.toHaveBeenCalled();
    log.mockRestore();
  });
});

describe('httpUrlOrNull', () => {
  it('keeps http(s) links and drops script or data links', async () => {
    const { httpUrlOrNull } = await import('./inbound-pipeline');
    expect(httpUrlOrNull('https://cdn.example/a.jpg')).toBe(
      'https://cdn.example/a.jpg'
    );
    expect(httpUrlOrNull('http://127.0.0.1:2785/m/1')).toBe(
      'http://127.0.0.1:2785/m/1'
    );
    expect(httpUrlOrNull('javascript:alert(1)')).toBeNull();
    expect(httpUrlOrNull('data:text/html,<script>')).toBeNull();
    expect(httpUrlOrNull('')).toBeNull();
    expect(httpUrlOrNull(null)).toBeNull();
  });
});
