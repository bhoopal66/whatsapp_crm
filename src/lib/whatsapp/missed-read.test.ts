import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { WhatsAppChannel } from './channels';
import {
  chatsToRead,
  holdsOneOf,
  knownKey,
  missedInChat,
  missedOnWhapi,
  type MissedJob,
} from './missed-read';
import {
  OpenWAError,
  getChatHistory,
  getContactPhone,
  listChats,
  type OpenWAChatSummary,
  type OpenWAHistoryMessage,
} from './openwa-api';

vi.mock('./openwa-api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./openwa-api')>()),
  getChatHistory: vi.fn(),
  getContactPhone: vi.fn(),
  listChats: vi.fn(),
}));

const history = vi.mocked(getChatHistory);
const chats = vi.mocked(listChats);
const phoneOf = vi.mocked(getContactPhone);

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const NUMBER = '22222222-2222-4222-8222-222222222222';
const DOWN = Date.parse('2026-12-18T07:47:00Z');
const BACK = Date.parse('2026-12-22T11:43:00Z');
/** Seconds, `minutes` after the number went down. */
const at = (minutes: number) => DOWN / 1000 + minutes * 60;

const CHAT = '971500000001@c.us';
const GROUP = '120363000000000001@g.us';

function job(over: Partial<MissedJob> = {}, personal = false): MissedJob {
  return {
    channel: {
      id: NUMBER,
      accountId: ACCOUNT,
      provider: 'openwa',
      phoneNumberId: 'sess-1',
      accessToken: 'key-1',
      isPersonal: personal,
    } as WhatsAppChannel,
    fromMs: DOWN,
    toMs: BACK,
    messages: new Set(),
    groupMessages: new Set(),
    groups: new Set([GROUP]),
    filesMayWait: false,
    ...over,
  };
}

const onWhapi = (over: Partial<MissedJob> = {}): MissedJob => {
  const base = job(over);
  return { ...base, channel: { ...base.channel, provider: 'whapi' } };
};

/** What the queue would hold, short: key, and the text it carries. */
const filed = (list: ReturnType<typeof missedOnWhapi>) =>
  list.map(({ event }) => {
    const p = event.payload as {
      message?: { text?: string | null; body?: string | null };
      ownSend?: { text?: string | null };
    };
    return [
      event.kind,
      event.eventKey,
      p.message?.text ?? p.message?.body ?? p.ownSend?.text ?? null,
    ];
  });

beforeEach(() => {
  vi.clearAllMocks();
  phoneOf.mockResolvedValue(null);
});

describe('knownKey', () => {
  it('is the same for one message, whatever id its chat goes by', () => {
    const key = knownKey('false_971500000001@c.us_3EB0A1B2C3D4E5F60718');
    expect(key).toBe('3EB0A1B2C3D4E5F60718');
    expect(knownKey('false_99887766554433@lid_3EB0A1B2C3D4E5F60718')).toBe(key);
    expect(
      knownKey(`false_${GROUP}_3EB0A1B2C3D4E5F60718_971500000001@c.us`)
    ).toBe(key);
  });

  it('is WhatsApp’s key of a Whapi id, without the copy’s suffix', () => {
    expect(knownKey('PrChssPU5fYHGA-gPUFkaesuQ')).toBe(
      knownKey('PrChssPU5fYHGA-gK4Fk7vSuQ')
    );
  });

  it('is the same at both gateways: a number of the other kind may have the message (475)', () => {
    expect(knownKey('PrChssPU5fYHGA-gPUFkaesuQ')).toBe(
      knownKey('false_971500000001@c.us_3EB0A1B2C3D4E5F60718')
    );
  });

  it('leaves an id it cannot read as it is', () => {
    expect(knownKey('wamid.X')).toBe('wamid.X');
  });
});

describe('missedOnWhapi', () => {
  const text = (id: string, minutes: number, over = {}) => ({
    id,
    type: 'text',
    from_me: false,
    chat_id: '971500000001@s.whatsapp.net',
    from: '971500000001',
    from_name: 'Asha',
    timestamp: at(minutes),
    text: { body: `text of ${id}` },
    ...over,
  });

  it('gives what the webhook would have recorded, oldest first', () => {
    const missed = missedOnWhapi(onWhapi(), [
      text('aaaaaaaaaaaa-x', 30),
      text('bbbbbbbbbbbb-x', 10, { chat_id: GROUP }),
    ]);
    expect(filed(missed)).toEqual([
      [
        'group_message',
        `whapi:group:${NUMBER}:bbbbbbbbbbbb-x`,
        'text of bbbbbbbbbbbb-x',
      ],
      ['message', `whapi:${NUMBER}:aaaaaaaaaaaa-x`, 'text of aaaaaaaaaaaa-x'],
    ]);
    expect(missed[0]).toMatchObject({
      atMs: at(10) * 1000,
      phone: '971500000001',
      event: { accountId: ACCOUNT, channel: NUMBER, provider: 'whapi' },
    });
  });

  it('leaves out what the CRM has, the phone’s own sends, reactions, other groups and other times', () => {
    const missed = missedOnWhapi(
      onWhapi({
        messages: new Set([knownKey('aaaaaaaaaaaa-live')]),
        groupMessages: new Set([knownKey('bbbbbbbbbbbb-live')]),
      }),
      [
        text('aaaaaaaaaaaa-x', 1),
        text('bbbbbbbbbbbb-x', 2, { chat_id: GROUP }),
        text('cccccccccccc-x', 3, { from_me: true }),
        text('dddddddddddd-x', 4, {
          type: 'action',
          text: undefined,
          action: { type: 'reaction', emoji: '👍', target: 'aaaaaaaaaaaa-x' },
        }),
        text('eeeeeeeeeeee-x', 5, { chat_id: '120363000000000009@g.us' }),
        text('ffffffffffff-x', -1),
        text('gggggggggggg-x', (BACK - DOWN) / 60_000 + 1),
      ]
    );
    expect(missed).toEqual([]);
  });
});

describe('holdsOneOf', () => {
  const { channel } = job();
  const OLD = `false_${CHAT}_3EB0A1B2C3D4E5F60718`;
  const own = `true_971500000002@c.us_3EB0A1B2C3D4E5F60799`;

  it('finds a message from before in its chat, under whatever id the chat has now', async () => {
    history
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { id: 'false_99887766554433@lid_3EB0000000000000' },
        { id: 'false_99887766554433@lid_3EB0A1B2C3D4E5F60718' },
      ]);
    expect(await holdsOneOf(channel, [own, OLD])).toBe(true);
    expect(history.mock.calls.map(([a]) => a.chatId)).toEqual([
      '971500000002@c.us',
      CHAT,
    ]);
  });

  it('a Whapi id names no chat, so nothing is asked and nothing is known', async () => {
    expect(await holdsOneOf(channel, ['PsqXn5SAiQt9Wzp-wAb4AAjZxA'])).toBe(
      false
    );
    expect(history).not.toHaveBeenCalled();
  });

  it('another phone has none of them; a chat that cannot be read says nothing', async () => {
    history
      .mockRejectedValueOnce(new OpenWAError('timed out', 503))
      .mockResolvedValueOnce([{ id: `false_${CHAT}_3EB0FFFFFFFFFFFF` }]);
    expect(await holdsOneOf(channel, [own, OLD])).toBe(false);
    history.mockRejectedValueOnce(new OpenWAError('unauthorized', 401));
    await expect(holdsOneOf(channel, [OLD])).rejects.toThrow('unauthorized');
  });
});

describe('chatsToRead', () => {
  const chat = (
    id: string,
    minutes: number | null,
    kind = 'individual'
  ): OpenWAChatSummary => ({
    id,
    name: null,
    kind,
    isGroup: kind === 'group',
    timestamp: minutes === null ? null : at(minutes),
  });

  it('takes the chats that moved since, and of the groups those the CRM keeps', async () => {
    chats.mockResolvedValue([
      chat(CHAT, 5),
      chat('971500000002@c.us', -5),
      chat('971500000003@c.us', null),
      chat(GROUP, 5, 'group'),
      chat('120363000000000009@g.us', 5, 'group'),
      chat('status@broadcast', 5, 'status'),
      chat('120363000000000002@newsletter', 5, 'channel'),
    ]);
    expect(await chatsToRead(job())).toEqual([CHAT, GROUP]);
    expect(await chatsToRead(job({}, true))).toEqual([
      CHAT,
      GROUP,
      '120363000000000009@g.us',
    ]);
  });

  it('reads page after page until a short one', async () => {
    const full = Array.from({ length: 1000 }, (_, i) => chat(`${i}@c.us`, -5));
    chats.mockResolvedValueOnce(full).mockResolvedValueOnce([chat(CHAT, 5)]);
    expect(await chatsToRead(job())).toEqual([CHAT]);
    expect(chats.mock.calls.map(([a]) => a.offset)).toEqual([0, 1000]);
  });
});

describe('missedInChat', () => {
  const upload = vi.fn();
  const storage = {
    from: () => ({
      upload,
      getPublicUrl: (path: string) => ({
        data: { publicUrl: `https://crm.example.com/chat-media/${path}` },
      }),
    }),
  } as unknown as Parameters<typeof missedInChat>[2];

  const said = (
    key: string,
    minutes: number,
    over: Partial<OpenWAHistoryMessage> = {}
  ): OpenWAHistoryMessage => ({
    id: `${over.fromMe ? 'true' : 'false'}_${over.chatId ?? CHAT}_${key}`,
    chatId: CHAT,
    from: over.fromMe ? '971500000099@c.us' : CHAT,
    to: over.fromMe ? CHAT : '971500000099@c.us',
    type: 'text',
    body: `text of ${key}`,
    timestamp: at(minutes),
    fromMe: false,
    isGroup: false,
    kind: 'individual',
    ...over,
  });

  /** From before the number went down: the chat is read no deeper. */
  const OLD = said('AAAA00', -1);

  beforeEach(() => {
    upload.mockResolvedValue({ error: null });
  });

  it('files what was written meanwhile and is not in the CRM', async () => {
    history.mockResolvedValue([
      said('AAAA01', -1),
      said('AAAA02', 1),
      said('AAAA03', 2),
      said('AAAA04', 3, { fromMe: true }),
    ]);
    const known = knownKey('false_99887766554433@lid_AAAA02');
    const missed = await missedInChat(
      job({ messages: new Set([known]) }),
      CHAT,
      storage
    );
    expect(missed.whole).toBe(true);
    expect(filed(missed.messages)).toEqual([
      ['message', `openwa:${NUMBER}:false_${CHAT}_AAAA03`, 'text of AAAA03'],
    ]);
    // Nothing to fetch a file for: one read.
    expect(history).toHaveBeenCalledTimes(1);
  });

  it('on a personal number also what its holder sent from the phone', async () => {
    history.mockResolvedValue([
      OLD,
      said('AAAA01', 1),
      said('AAAA02', 2, { fromMe: true }),
    ]);
    const { messages: missed } = await missedInChat(
      job({}, true),
      CHAT,
      storage
    );
    expect(filed(missed).map(([kind, key]) => [kind, key])).toEqual([
      ['message', `openwa:${NUMBER}:false_${CHAT}_AAAA01`],
      ['own_send', `openwa:own:${NUMBER}:true_${CHAT}_AAAA02`],
    ]);
    expect(missed[1].phone).toBe('971500000001');
  });

  it('a group: everybody’s messages, by the group’s own list of known ones', async () => {
    const inGroup = (key: string, minutes: number, fromMe = false) =>
      said(key, minutes, {
        id: `${fromMe}_${GROUP}_${key}_971500000001@c.us`,
        chatId: GROUP,
        from: GROUP,
        author: '971500000001@c.us',
        isGroup: true,
        kind: 'group',
        fromMe,
      });
    const A = '3EB0A1B2C3D4E5F60711';
    const B = '3EB0A1B2C3D4E5F60722';
    history.mockResolvedValue([inGroup(A, 1), inGroup(B, 2)]);
    const { messages: missed } = await missedInChat(
      job({ messages: new Set([B]), groupMessages: new Set([A]) }),
      GROUP,
      storage
    );
    expect(filed(missed)).toEqual([
      [
        'group_message',
        `openwa:group:${NUMBER}:false_${GROUP}_${B}_971500000001@c.us`,
        `text of ${B}`,
      ],
    ]);
    expect(missed[0].phone).toBe('971500000001');
  });

  const busy = (count: number, from: number) =>
    Array.from({ length: count }, (_, i) =>
      said(`BB${String(i).padStart(4, '0')}`, from + i / 100)
    );

  it('reads deeper only while the chat’s newest messages do not reach back', async () => {
    history
      .mockResolvedValueOnce(busy(100, 1))
      .mockResolvedValueOnce([OLD, ...busy(499, 1)]);
    const missed = await missedInChat(job(), CHAT, storage);
    expect(missed.messages).toHaveLength(499);
    expect(missed.whole).toBe(true);
    expect(history.mock.calls.map(([a]) => [a.limit, a.deep])).toEqual([
      [100, undefined],
      [500, true],
    ]);
  });

  it('a short answer is no end: the gateway leaves notices out after it has counted them', async () => {
    history
      .mockResolvedValueOnce(busy(99, 1))
      .mockResolvedValueOnce(busy(300, 1))
      .mockResolvedValueOnce(busy(300, 1));
    const missed = await missedInChat(job(), CHAT, storage);
    expect(missed.messages).toHaveLength(300);
    expect(missed.whole).toBe(true);
    expect(history.mock.calls.map(([a]) => a.limit)).toEqual([100, 500, 2000]);
  });

  it('says so when even the deepest read does not reach back', async () => {
    history
      .mockResolvedValueOnce(busy(100, 1))
      .mockResolvedValueOnce(busy(500, 1))
      .mockResolvedValueOnce(busy(2000, 1));
    const missed = await missedInChat(job(), CHAT, storage);
    expect(missed.messages).toHaveLength(2000);
    expect(missed.whole).toBe(false);
  });

  it('goes on with the newest hundred when the deep read fails, and says so; not when the gateway refuses us', async () => {
    history
      .mockResolvedValueOnce(busy(100, 1))
      .mockRejectedValueOnce(new OpenWAError('timed out', 503));
    const missed = await missedInChat(job(), CHAT, storage);
    expect(missed.messages).toHaveLength(100);
    expect(missed.whole).toBe(false);

    // Nothing of it is new to the CRM: what lies further back still may be.
    history
      .mockResolvedValueOnce(busy(100, 1))
      .mockRejectedValueOnce(new OpenWAError('timed out', 503));
    const known = busy(100, 1).map((m) => knownKey(m.id));
    expect(
      await missedInChat(job({ messages: new Set(known) }), CHAT, storage)
    ).toEqual({ messages: [], whole: false });

    history
      .mockResolvedValueOnce(busy(100, 1))
      .mockRejectedValueOnce(new OpenWAError('unauthorized', 401));
    await expect(missedInChat(job(), CHAT, storage)).rejects.toThrow(
      'unauthorized'
    );
  });

  const photo = (key: string, minutes: number) =>
    said(key, minutes, { type: 'image', body: 'the invoice' });
  const bytes = Buffer.from('a photo').toString('base64');
  const mediaOf = (list: ReturnType<typeof missedOnWhapi>) =>
    list.map(
      ({ event }) =>
        (event.payload as { message: { media: { link?: string } | null } })
          .message.media
    );

  it('stores the files it was given, and queues our link instead of the bytes', async () => {
    const list = [said('AAAA01', 1), photo('AAAA02', 2), photo('AAAA03', 3)];
    history.mockResolvedValueOnce([OLD, ...list]).mockResolvedValueOnce([
      list[0],
      {
        ...list[1],
        media: { mimetype: 'image/jpeg', data: bytes, sizeBytes: 7 },
      },
      // Past the gateway's 25 MiB in one answer.
      { ...list[2], media: { mimetype: 'image/jpeg', omitted: true } },
    ]);
    const { messages: missed, whole } = await missedInChat(
      job(),
      CHAT,
      storage
    );
    expect(whole).toBe(true);
    expect(missed.map((m) => m.withoutFile)).toEqual([
      undefined,
      undefined,
      true,
    ]);

    expect(history.mock.calls[1][0]).toMatchObject({
      includeMedia: true,
      limit: 7,
    });
    expect(upload).toHaveBeenCalledTimes(1);
    expect(upload.mock.calls[0][1]).toEqual(Buffer.from('a photo'));
    const [none, stored, omitted] = mediaOf(missed);
    expect(none).toBeNull();
    expect(stored?.link).toBe(
      `https://crm.example.com/chat-media/${upload.mock.calls[0][0]}`
    );
    expect(omitted).toMatchObject({ id: `${CHAT}/false_${CHAT}_AAAA03` });
    expect(omitted?.link ?? null).toBeNull();
    expect(JSON.stringify(missed)).not.toContain(bytes);
  });

  it('a file that cannot be read: its message waits for the second reading, the rest comes', async () => {
    const list = [OLD, said('AAAA01', 1), photo('AAAA02', 2)];
    const keys = (found: Awaited<ReturnType<typeof missedInChat>>) =>
      found.messages.map((m) => [m.event.eventKey.slice(-6), m.withoutFile]);
    for (const failed of [
      () => history.mockRejectedValueOnce(new OpenWAError('timed out', 503)),
      () =>
        history.mockResolvedValueOnce([
          { ...list[2], media: { mimetype: 'image/jpeg', omitted: true } },
        ]),
    ]) {
      history.mockResolvedValueOnce(list);
      failed();
      const first = await missedInChat(
        job({ filesMayWait: true }),
        CHAT,
        storage
      );
      expect(keys(first)).toEqual([['AAAA01', undefined]]);
      expect(first.whole).toBe(false);

      history.mockResolvedValueOnce(list);
      failed();
      const second = await missedInChat(job(), CHAT, storage);
      expect(keys(second)).toEqual([
        ['AAAA01', undefined],
        ['AAAA02', true],
      ]);
      expect(second.whole).toBe(true);
    }
    expect(upload).not.toHaveBeenCalled();
  });

  it('asks the gateway for the number WhatsApp hides, once a chat', async () => {
    const LID = '99887766554433@lid';
    history.mockResolvedValue([
      said('AAAA01', 1, { chatId: LID, from: LID }),
      said('AAAA02', 2, { chatId: LID, from: LID }),
    ]);
    phoneOf.mockResolvedValue('971500000007');
    const { messages: missed } = await missedInChat(job(), LID, storage);
    expect(missed.map((m) => m.phone)).toEqual([
      '971500000007',
      '971500000007',
    ]);
    expect(phoneOf).toHaveBeenCalledTimes(1);
    expect(phoneOf.mock.calls[0][0]).toMatchObject({ contactId: LID });
  });

  it('so too for what the phone sent there, or each message would ask by itself', async () => {
    const LID = '99887766554433@lid';
    const sent = { chatId: LID, from: '971500000099@c.us', to: LID };
    history.mockResolvedValue([
      said('AAAA01', 1, { ...sent, fromMe: true }),
      said('AAAA02', 2, { ...sent, fromMe: true }),
    ]);
    phoneOf.mockResolvedValue('971500000007');
    const read = () => missedInChat(job({}, true), LID, storage);
    const peers = async () =>
      (await read()).messages.map((m) => [
        m.phone,
        (m.event.payload as { ownSend: { peerPhone: string | null } }).ownSend
          .peerPhone,
      ]);
    expect(await peers()).toEqual(
      Array(2).fill(['971500000007', '971500000007'])
    );
    expect(phoneOf).toHaveBeenCalledTimes(1);

    // Not known to the gateway: filed under the hidden id, as a delivery is.
    phoneOf.mockResolvedValue(null);
    expect(await peers()).toEqual(Array(2).fill([null, null]));

    const refusal = new OpenWAError('ThrottlerException: x', 429);
    phoneOf.mockRejectedValue(refusal);
    await expect(read()).rejects.toBe(refusal);
  });
});
