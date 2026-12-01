import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  findOrCreateContact: vi.fn(),
  findOrCreatePersonalChat: vi.fn(),
  resolveInboundMediaUrl: vi.fn(),
}));

vi.mock('./inbound-pipeline', () => ({
  findOrCreateContact: h.findOrCreateContact,
  findOrCreatePersonalChat: h.findOrCreatePersonalChat,
  resolveInboundMediaUrl: h.resolveInboundMediaUrl,
}));

import type { WhatsAppChannel } from './channels';
import { persistOwnSend } from './own-send';

const CHANNEL = {
  id: 'cfg-1',
  accountId: 'acct-1',
  provider: 'openwa',
  isPersonal: true,
  personalUserId: 'owner-1',
} as unknown as WhatsAppChannel;

const SEND = {
  id: 'wamid-1',
  peerPhone: '971501234567',
  text: 'typed on the phone',
  timestamp: '1793174400',
};

const state = {
  existing: [] as { id: string }[],
  onNumber: [] as { id: string }[],
  summaryFilters: [] as string[],
  inserted: [{ id: 'm1' }] as { id: string }[],
  upserts: [] as { row: Record<string, unknown>; opts: unknown }[],
  updates: [] as Record<string, unknown>[],
  reads: [] as Record<string, unknown>[],
  removed: [] as { bucket: string; paths: string[] }[],
};

function fakeDb() {
  return {
    storage: {
      from: (bucket: string) => ({
        remove: async (paths: string[]) => {
          state.removed.push({ bucket, paths });
          return { error: null };
        },
      }),
    },
    from: (table: string) => {
      if (table === 'messages') {
        return {
          select: () => {
            const filters: Record<string, unknown> = {};
            const b = {
              eq: (c: string, v: unknown) => {
                filters[c] = v;
                return b;
              },
              limit: async () => {
                state.reads.push(filters);
                return {
                  data:
                    'channel_id' in filters ? state.onNumber : state.existing,
                  error: null,
                };
              },
            };
            return b;
          },
          upsert: (row: Record<string, unknown>, opts: unknown) => {
            state.upserts.push({ row, opts });
            return {
              select: async () => ({ data: state.inserted, error: null }),
            };
          },
        };
      }
      return {
        update: (patch: Record<string, unknown>) => {
          state.updates.push(patch);
          return {
            eq: () => ({
              or: async (f: string) => {
                state.summaryFilters.push(f);
                return { error: null };
              },
            }),
          };
        },
      };
    },
  } as never;
}

beforeEach(() => {
  vi.resetAllMocks();
  state.existing = [];
  state.onNumber = [];
  state.summaryFilters = [];
  state.inserted = [{ id: 'm1' }];
  state.upserts = [];
  state.updates = [];
  state.reads = [];
  state.removed = [];
  h.findOrCreateContact.mockResolvedValue({ contact: { id: 'contact-1' } });
  h.findOrCreatePersonalChat.mockResolvedValue({
    conversation: { id: 'conv-1' },
  });
});

describe('persistOwnSend', () => {
  it('skips a channel that is not a personal number', async () => {
    const out = await persistOwnSend(
      fakeDb(),
      {
        ...CHANNEL,
        isPersonal: false,
        personalUserId: null,
      } as WhatsAppChannel,
      SEND
    );
    expect(out).toBe('skipped');
    expect(h.findOrCreateContact).not.toHaveBeenCalled();
  });

  it('never renames a contact: findOrCreateContact gets rename:false', async () => {
    await persistOwnSend(fakeDb(), CHANNEL, SEND);
    expect(h.findOrCreateContact).toHaveBeenCalledWith(
      'acct-1',
      'owner-1',
      '971501234567',
      '971501234567',
      { rename: false }
    );
  });

  it('returns exists, without inserting, when the id is already a row', async () => {
    state.existing = [{ id: 'old' }];
    const out = await persistOwnSend(fakeDb(), CHANNEL, SEND);
    expect(out).toBe('exists');
    expect(state.reads[1]).toEqual({
      conversation_id: 'conv-1',
      message_id: 'wamid-1',
    });
    expect(state.upserts).toHaveLength(0);
    expect(state.updates).toHaveLength(0);
  });

  it('inserts the owner’s message with the phone’s timestamp', async () => {
    const out = await persistOwnSend(fakeDb(), CHANNEL, SEND);
    expect(out).toBe('inserted');
    expect(state.upserts).toHaveLength(1);
    expect(state.upserts[0].row).toEqual({
      conversation_id: 'conv-1',
      sender_type: 'agent',
      sender_id: 'owner-1',
      content_type: 'text',
      content_text: 'typed on the phone',
      message_id: 'wamid-1',
      status: 'sent',
      provider: 'openwa',
      channel_id: 'cfg-1',
      created_at: new Date(1793174400 * 1000).toISOString(),
    });
    expect(state.upserts[0].opts).toEqual({
      onConflict: 'conversation_id,message_id',
      ignoreDuplicates: true,
    });
  });

  it('updates only the chat summary, never unread or status', async () => {
    await persistOwnSend(fakeDb(), CHANNEL, SEND);
    expect(state.updates).toHaveLength(1);
    expect(Object.keys(state.updates[0]).sort()).toEqual([
      'last_message_at',
      'last_message_text',
      'updated_at',
    ]);
    expect(state.updates[0].last_message_text).toBe('typed on the phone');
    expect(state.updates[0].last_message_at).toBe(
      new Date(1793174400 * 1000).toISOString()
    );
  });

  it('returns exists before any contact lookup when the number already holds the id', async () => {
    state.onNumber = [{ id: 'filed-elsewhere' }];
    const out = await persistOwnSend(fakeDb(), CHANNEL, SEND);
    expect(out).toBe('exists');
    expect(state.reads[0]).toEqual({
      channel_id: 'cfg-1',
      message_id: 'wamid-1',
    });
    expect(h.findOrCreateContact).not.toHaveBeenCalled();
    expect(state.upserts).toHaveLength(0);
  });

  it('moves the summary forward only', async () => {
    await persistOwnSend(fakeDb(), CHANNEL, SEND);
    const at = new Date(1793174400 * 1000).toISOString();
    expect(state.summaryFilters).toEqual([
      `last_message_at.is.null,last_message_at.lt.${at}`,
    ]);
  });

  it('returns exists and leaves the summary when the upsert lost a race', async () => {
    state.inserted = [];
    const out = await persistOwnSend(fakeDb(), CHANNEL, SEND);
    expect(out).toBe('exists');
    expect(state.updates).toHaveLength(0);
  });
});

describe('persistOwnSend: files sent from the phone', () => {
  const LINK = 'https://crm.example/storage/v1/object/public/chat-media/x.pdf';
  const DOC = {
    ...SEND,
    text: '[document]',
    kind: 'document' as const,
    caption: null,
    media: {
      id: '971501234567@c.us|wamid-1',
      link: null,
      mimeType: 'application/pdf',
      filename: 'salary.pdf',
      fileSize: 1234,
    },
  };
  const VOICE = {
    ...SEND,
    text: '[voice note]',
    kind: 'audio' as const,
    caption: null,
    media: { ...DOC.media, mimeType: 'audio/ogg; codecs=opus', filename: null },
  };

  it('stores a document as media with our mirrored link', async () => {
    h.resolveInboundMediaUrl.mockResolvedValue(LINK);
    const out = await persistOwnSend(fakeDb(), CHANNEL, DOC);
    expect(out).toBe('inserted');
    expect(h.resolveInboundMediaUrl).toHaveBeenCalledWith(
      { id: 'wamid-1', media: DOC.media, timestamp: '1793174400' },
      CHANNEL,
      { accountId: 'acct-1' }
    );
    expect(state.upserts[0].row).toMatchObject({
      content_type: 'document',
      // No caption: the filename, as an inbound document.
      content_text: 'salary.pdf',
      media_url: LINK,
      media_type: 'application/pdf',
      sender_type: 'agent',
      sender_id: 'owner-1',
      message_id: 'wamid-1',
    });
    expect(state.updates[0].last_message_text).toBe('salary.pdf');
  });

  it('stores a voice note as audio with no caption, previewed as [audio]', async () => {
    h.resolveInboundMediaUrl.mockResolvedValue(LINK);
    await persistOwnSend(fakeDb(), CHANNEL, VOICE);
    expect(state.upserts[0].row).toMatchObject({
      content_type: 'audio',
      content_text: null,
      media_url: LINK,
      media_type: 'audio/ogg; codecs=opus',
    });
    expect(state.updates[0].last_message_text).toBe('[audio]');
  });

  it('keeps the caption, and stores a sticker as an image', async () => {
    h.resolveInboundMediaUrl.mockResolvedValue(LINK);
    await persistOwnSend(fakeDb(), CHANNEL, {
      ...DOC,
      kind: 'image',
      caption: 'the brochure',
    });
    expect(state.upserts[0].row).toMatchObject({
      content_type: 'image',
      content_text: 'the brochure',
    });
    state.upserts = [];
    await persistOwnSend(fakeDb(), CHANNEL, { ...DOC, kind: 'sticker' });
    expect(state.upserts[0].row).toMatchObject({
      content_type: 'image',
      content_text: null,
    });
  });

  it('falls back to the placeholder text row when the file cannot be fetched', async () => {
    h.resolveInboundMediaUrl.mockResolvedValue(null);
    const out = await persistOwnSend(fakeDb(), CHANNEL, VOICE);
    expect(out).toBe('inserted');
    expect(state.upserts[0].row.content_type).toBe('text');
    expect(state.upserts[0].row.content_text).toBe('[voice note]');
    expect(state.upserts[0].row).not.toHaveProperty('media_url');
    expect(state.updates[0].last_message_text).toBe('[voice note]');
  });

  it('never downloads for a send already filed (a CRM echo or a redelivery)', async () => {
    state.onNumber = [{ id: 'crm-send' }];
    expect(await persistOwnSend(fakeDb(), CHANNEL, DOC)).toBe('exists');
    state.onNumber = [];
    state.existing = [{ id: 'crm-send' }];
    expect(await persistOwnSend(fakeDb(), CHANNEL, DOC)).toBe('exists');
    expect(h.resolveInboundMediaUrl).not.toHaveBeenCalled();
    expect(state.upserts).toHaveLength(0);
  });

  describe('an echo of the CRM’s own file send, filed while it downloaded', () => {
    const ACCT = '0b7c1e2a-3d4f-4a5b-8c6d-7e8f9a0b1c2d';
    const OWN_CHANNEL = { ...CHANNEL, accountId: ACCT } as WhatsAppChannel;
    const PATH = `account-${ACCT}/openwa-wamid-1.pdf`;
    const OWN_LINK = `https://sb.test/storage/v1/object/public/chat-media/${PATH}`;

    it('re-checks after the fetch, returns exists and removes the upload', async () => {
      h.resolveInboundMediaUrl.mockImplementation(async () => {
        // The CRM's own row lands while the file is being fetched.
        state.onNumber = [
          {
            id: 'crm-send',
            media_url: `https://sb.test/storage/v1/object/public/chat-media/account-${ACCT}/crm.pdf`,
          } as { id: string },
        ];
        return OWN_LINK;
      });
      const out = await persistOwnSend(fakeDb(), OWN_CHANNEL, DOC);
      expect(out).toBe('exists');
      expect(state.reads[2]).toEqual({
        channel_id: 'cfg-1',
        message_id: 'wamid-1',
      });
      expect(state.upserts).toHaveLength(0);
      expect(state.updates).toHaveLength(0);
      expect(state.removed).toEqual([{ bucket: 'chat-media', paths: [PATH] }]);
    });

    it('keeps the object when the row filed meanwhile holds it (a redelivery)', async () => {
      h.resolveInboundMediaUrl.mockImplementation(async () => {
        state.onNumber = [
          { id: 'same-send', media_url: OWN_LINK } as { id: string },
        ];
        return OWN_LINK;
      });
      expect(await persistOwnSend(fakeDb(), OWN_CHANNEL, DOC)).toBe('exists');
      expect(state.upserts).toHaveLength(0);
      expect(state.removed).toEqual([]);
    });

    it('never removes an object outside this account', async () => {
      h.resolveInboundMediaUrl.mockImplementation(async () => {
        state.onNumber = [{ id: 'crm-send' }];
        return LINK;
      });
      expect(await persistOwnSend(fakeDb(), OWN_CHANNEL, DOC)).toBe('exists');
      expect(state.removed).toEqual([]);
    });
  });

  it('files a payload queued before kinds existed as its text, with no download', async () => {
    const old = { ...SEND, text: '[document] the contract' };
    expect(await persistOwnSend(fakeDb(), CHANNEL, old)).toBe('inserted');
    expect(h.resolveInboundMediaUrl).not.toHaveBeenCalled();
    expect(state.upserts[0].row).toMatchObject({
      content_type: 'text',
      content_text: '[document] the contract',
    });
  });

  it('stores a location as a location row', async () => {
    await persistOwnSend(fakeDb(), CHANNEL, {
      ...SEND,
      text: '[location]',
      kind: 'location',
      location: {
        latitude: 25.2,
        longitude: 55.27,
        name: 'Office',
        address: 'Sheikh Zayed Rd',
      },
    });
    expect(h.resolveInboundMediaUrl).not.toHaveBeenCalled();
    expect(state.upserts[0].row).toMatchObject({
      content_type: 'location',
      content_text: 'Office - Sheikh Zayed Rd - 25.2,55.27',
    });
    expect(state.updates[0].last_message_text).toBe(
      'Office - Sheikh Zayed Rd - 25.2,55.27'
    );
  });
});

describe('persistOwnSend: onPersistFailure', () => {
  it.each([
    ['contact', h.findOrCreateContact],
    ['conversation', h.findOrCreatePersonalChat],
  ])('no %s: skipped, or thrown when asked to', async (stage, mock) => {
    mock.mockResolvedValue(null);
    expect(await persistOwnSend(fakeDb(), CHANNEL, SEND)).toBe('skipped');
    await expect(
      persistOwnSend(fakeDb(), CHANNEL, SEND, { onPersistFailure: 'throw' })
    ).rejects.toMatchObject({ name: 'InboundPersistError', stage });
  });
});
