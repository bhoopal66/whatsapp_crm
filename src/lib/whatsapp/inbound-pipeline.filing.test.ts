import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { WhatsAppChannel } from '@/lib/whatsapp/channels';
import type { NormalizedInboundMessage } from '@/lib/whatsapp/inbound';

/**
 * Scope: how an inbound attachment is filed in the customer's documents
 * and offered to the case desk (`fileInboundAttachment`). Arrival and
 * the later retry (`inbound-media-retry.ts`) both file through it, so a
 * file that turns up late is filed by the same rules.
 */

const h = vi.hoisted(() => ({
  admin: { rpc: vi.fn(), storage: { from: vi.fn() } },
  recordCustomerDocument: vi.fn(),
  fileWithDurableCopy: vi.fn(),
  routeDeskDocument: vi.fn(),
}));

vi.mock('@/lib/flows/admin-client', () => ({ supabaseAdmin: () => h.admin }));
vi.mock('@/lib/customer-docs/record', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  recordCustomerDocument: h.recordCustomerDocument,
}));
vi.mock('@/lib/customer-docs/filing-copy', () => ({
  fileWithDurableCopy: h.fileWithDurableCopy,
  isOwnStorageUrl: (url: string, accountId: string) =>
    url.startsWith(`https://db.example.com/chat-media/account-${accountId}/`),
}));
vi.mock('@/lib/desk/route-inbound', () => ({
  routeDeskDocument: h.routeDeskDocument,
}));

import { fileInboundAttachment } from './inbound-pipeline';

const OWN = 'https://db.example.com/chat-media/account-acct-1/inbound/a.pdf';
const GATEWAY = 'https://files.example.com/whapi/a.pdf';

function channel(over: Partial<WhatsAppChannel> = {}): WhatsAppChannel {
  return {
    id: 'ch-1',
    accountId: 'acct-1',
    provider: 'whapi',
    accessToken: 'tok-1',
    isPersonal: false,
    ...over,
  } as WhatsAppChannel;
}

const message = {
  id: 'wamid-1',
  type: 'document',
  text: 'our licence',
  timestamp: '1796741400',
  media: {
    id: 'media-1',
    link: null,
    mimeType: 'application/pdf',
    filename: 'licence.pdf',
    fileSize: 4096,
  },
} as unknown as NormalizedInboundMessage;

function args(over: Record<string, unknown> = {}) {
  return {
    channel: channel(),
    accountId: 'acct-1',
    contactId: 'contact-1',
    conversationId: 'conv-1',
    messageRowId: 'row-1',
    message,
    mediaUrl: OWN as string | null,
    mediaType: 'application/pdf' as string | null,
    receivedAt: '2026-12-07T14:34:00.000Z',
    ...over,
  };
}

const RECORD = {
  accountId: 'acct-1',
  contactId: 'contact-1',
  conversationId: 'conv-1',
  messageRowId: 'row-1',
  source: 'chat',
  kind: 'document',
  mime: 'application/pdf',
  originalName: 'licence.pdf',
  caption: 'our licence',
  receivedAt: '2026-12-07T14:34:00.000Z',
};

const DESK = {
  accountId: 'acct-1',
  messageRowId: 'row-1',
  channelId: 'ch-1',
  mime: 'application/pdf',
  originalName: 'licence.pdf',
  caption: 'our licence',
};

beforeEach(() => {
  vi.clearAllMocks();
  h.recordCustomerDocument.mockResolvedValue('DOC-1');
});

describe('fileInboundAttachment', () => {
  it('records our own copy at once and offers it to the case desk', async () => {
    await expect(fileInboundAttachment(args())).resolves.toBeNull();

    expect(h.recordCustomerDocument).toHaveBeenCalledWith(h.admin, {
      ...RECORD,
      mediaUrl: OWN,
    });
    expect(h.routeDeskDocument).toHaveBeenCalledWith(h.admin, {
      ...DESK,
      mediaUrl: OWN,
    });
    expect(h.fileWithDurableCopy).not.toHaveBeenCalled();
  });

  it('offers nothing to the desk when the document was not recorded', async () => {
    h.recordCustomerDocument.mockResolvedValue(null);
    await fileInboundAttachment(args());
    expect(h.routeDeskDocument).not.toHaveBeenCalled();
  });

  it('files nothing sent to a staff member’s personal number', async () => {
    await expect(
      fileInboundAttachment(args({ channel: channel({ isPersonal: true }) }))
    ).resolves.toBeNull();
    expect(h.recordCustomerDocument).not.toHaveBeenCalled();
    expect(h.fileWithDurableCopy).not.toHaveBeenCalled();
  });

  it('hands back the slow filing of a gateway link, to be awaited by the caller', async () => {
    h.fileWithDurableCopy.mockResolvedValue({ mediaUrl: OWN });

    const later = await fileInboundAttachment(args({ mediaUrl: GATEWAY }));

    // Nothing has run yet: making the copy can take 20 s.
    expect(later).toBeTypeOf('function');
    expect(h.fileWithDurableCopy).not.toHaveBeenCalled();
    expect(h.recordCustomerDocument).not.toHaveBeenCalled();

    await later!();

    const call = h.fileWithDurableCopy.mock.calls[0][0];
    expect(call.admin).toBe(h.admin);
    expect(call.channel()).toEqual(channel());
    expect(call.media).toEqual({
      link: GATEWAY,
      id: 'media-1',
      objectId: 'media-1',
      mimeType: 'application/pdf',
      fileSize: 4096,
      fileName: 'licence.pdf',
      messageTimestamp: '1796741400',
    });
    expect(call.record).toEqual(RECORD);
    expect(h.routeDeskDocument).toHaveBeenCalledWith(h.admin, {
      ...DESK,
      mediaUrl: OWN,
    });
  });

  it('asks for the media id again when the row holds our proxy path', async () => {
    h.fileWithDurableCopy.mockResolvedValue(null);

    const later = await fileInboundAttachment(
      args({ mediaUrl: '/api/whatsapp/media/media-1' })
    );
    await later!();

    expect(h.fileWithDurableCopy.mock.calls[0][0].media).toMatchObject({
      link: null,
      id: 'media-1',
    });
    // Not filed, so not offered.
    expect(h.routeDeskDocument).not.toHaveBeenCalled();
  });

  it.each([
    ['there is no file', { mediaUrl: null }],
    [
      'the kind is not one the folder keeps (a voice note)',
      { mediaUrl: GATEWAY, message: { ...message, type: 'voice' } },
    ],
    [
      'the message carries no attachment',
      { mediaUrl: GATEWAY, message: { ...message, media: null } },
    ],
  ])('has nothing more to do when %s', async (_name, over) => {
    await expect(fileInboundAttachment(args(over))).resolves.toBeNull();
    expect(h.recordCustomerDocument).not.toHaveBeenCalled();
    expect(h.fileWithDurableCopy).not.toHaveBeenCalled();
  });
});
