import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SupabaseClient } from '@supabase/supabase-js';

import type { WhatsAppChannel } from './channels';
import type { NormalizedInboundMessage } from './inbound';

/**
 * Scope: the second try for an inbound attachment that arrived without
 * its file. Which rows are due, what is asked of the gateway, when a
 * file is stored on the row and filed, and when the row is left alone.
 * Storing itself is `inbound-pipeline.media.test.ts`; filing is
 * `inbound-pipeline.filing.test.ts`.
 */

const h = vi.hoisted(() => ({
  loadChannels: vi.fn(),
  fetchInboundMessage: vi.fn(),
  getMediaUrl: vi.fn(),
  resolveInboundMediaUrl: vi.fn(),
  fileInboundAttachment: vi.fn(),
}));

vi.mock('./channels', () => ({ loadChannels: h.loadChannels }));
vi.mock('./provider', () => ({
  fetchInboundMessage: h.fetchInboundMessage,
  getMediaUrl: h.getMediaUrl,
}));
vi.mock('./inbound-pipeline', () => ({
  resolveInboundMediaUrl: h.resolveInboundMediaUrl,
  fileInboundAttachment: h.fileInboundAttachment,
}));

import {
  MISSING_MEDIA_COLUMNS,
  RETRY_BATCH,
  RETRY_BUDGET_MS,
  RETRY_PAGE,
  RETRY_SCAN,
  findMissingInboundMedia,
  isRetryDue,
  retryGapMs,
  retryInboundMedia,
  retryReportLine,
  runInboundMediaRetry,
  type MissingMediaRow,
} from './inbound-media-retry';

const NOW = Date.parse('2026-12-07T15:00:00Z');
const STORED = 'https://db.example.com/storage/v1/object/public/chat-media/x';
const LINK = 'https://gate.example.com/media/file-1';

type Answer = { data: unknown; error: { message: string } | null };
type Call = {
  table: string;
  op: 'select' | 'update';
  patch?: unknown;
  filters: unknown[][];
};

/**
 * The rows the messages read finds, in the order the database gives them,
 * or an answer as it is (an error). A function is asked on each read
 * (`n` counts them from 0), for rows that change between two pages.
 */
type MessagesAnswer = Answer | ((n: number) => MissingMediaRow[]);

/**
 * A stand-in for the query builder: records each call, answers per table
 * and verb. A messages read with `.range(from, to)` gets those rows of
 * the fixture, as PostgREST would.
 */
function fakeDb(answers: {
  messages?: MessagesAnswer;
  conversations?: Answer;
  update?: Answer;
}) {
  const calls: Call[] = [];
  let messageReads = 0;
  const builder = (call: Call) => {
    calls.push(call);
    const chain: Record<string, unknown> = {};
    for (const verb of [
      'eq',
      'in',
      'is',
      'or',
      'gte',
      'lte',
      'order',
      'range',
      'limit',
    ]) {
      chain[verb] = (...args: unknown[]) => {
        call.filters.push([verb, ...args]);
        return chain;
      };
    }
    chain.select = (...args: unknown[]) => {
      call.filters.push(['select', ...args]);
      return chain;
    };
    const messagesAnswer = (): Answer => {
      const given = answers.messages ?? { data: [], error: null };
      const all =
        typeof given === 'function' ? given(messageReads++) : given.data;
      if (typeof given !== 'function' && given.error) return given;
      if (!Array.isArray(all)) return { data: all, error: null };
      const range = call.filters.find((f) => f[0] === 'range');
      const limit = call.filters.find((f) => f[0] === 'limit');
      const [from, to] = range
        ? (range.slice(1) as [number, number])
        : [0, limit ? (limit[1] as number) - 1 : all.length - 1];
      return { data: all.slice(from, to + 1), error: null };
    };
    chain.then = (
      resolve: (a: Answer) => unknown,
      reject: (e: unknown) => unknown
    ) => {
      const answer =
        call.op === 'update'
          ? (answers.update ?? { data: [{ id: 'row-1' }], error: null })
          : call.table === 'messages'
            ? messagesAnswer()
            : (answers.conversations ?? { data: [], error: null });
      return Promise.resolve(answer).then(resolve, reject);
    };
    return chain;
  };
  const db = {
    from: (table: string) => ({
      select: (columns: string) =>
        builder({ table, op: 'select', filters: [['select', columns]] }),
      update: (patch: unknown) =>
        builder({ table, op: 'update', patch, filters: [] }),
    }),
  };
  return { db: db as unknown as SupabaseClient, calls };
}

function channel(over: Partial<WhatsAppChannel> = {}): WhatsAppChannel {
  return {
    id: 'ch-1',
    accountId: 'acct-1',
    provider: 'whapi',
    label: null,
    phoneNumberId: 'p1',
    wabaId: null,
    accessToken: 'tok-1',
    appSecret: null,
    isPrimary: true,
    mirrorInboundMedia: true,
    status: 'connected',
    isPersonal: false,
    personalUserId: null,
    ...over,
  };
}

function row(over: Partial<MissingMediaRow> = {}): MissingMediaRow {
  return {
    id: 'row-1',
    conversation_id: 'conv-1',
    channel_id: 'ch-1',
    message_id: 'wamid-1',
    media_type: 'application/pdf',
    created_at: '2026-12-07T14:50:00.000Z',
    received_late_at: null,
    ...over,
  };
}

function inbound(
  over: Partial<NormalizedInboundMessage> = {}
): NormalizedInboundMessage {
  return {
    id: 'wamid-1',
    type: 'document',
    text: null,
    timestamp: '1796741400',
    fromMe: false,
    media: {
      id: 'media-1',
      link: LINK,
      mimeType: 'application/pdf',
      filename: 'statement.pdf',
      fileSize: 4096,
    },
    ...over,
  } as NormalizedInboundMessage;
}

const CONVERSATIONS: Answer = {
  data: [{ id: 'conv-1', account_id: 'acct-1', contact_id: 'contact-1' }],
  error: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  h.loadChannels.mockResolvedValue([channel()]);
  h.fetchInboundMessage.mockResolvedValue(inbound());
  h.resolveInboundMediaUrl.mockResolvedValue(STORED);
  h.fileInboundAttachment.mockResolvedValue(null);
});

/** `count` rows of one age, ids in the order the database sorts them. */
function manyRows(count: number, prefix = 'row'): MissingMediaRow[] {
  return Array.from({ length: count }, (_, i) => {
    const id = `${prefix}-${String(i).padStart(4, '0')}`;
    return row({ id, message_id: `wamid-${id}` });
  });
}

describe('findMissingInboundMedia', () => {
  it('reads customer messages on Whapi that need a file, have none, and are a minute to a day old, newest first', async () => {
    const { db, calls } = fakeDb({
      messages: { data: [row()], error: null },
    });
    await expect(findMissingInboundMedia(db, NOW)).resolves.toEqual({
      rows: [row()],
      complete: true,
    });

    expect(calls).toHaveLength(1);
    expect(calls[0].table).toBe('messages');
    expect(calls[0].filters).toEqual([
      ['select', MISSING_MEDIA_COLUMNS],
      ['eq', 'sender_type', 'customer'],
      ['eq', 'provider', 'whapi'],
      ['in', 'content_type', ['image', 'video', 'audio', 'document']],
      ['is', 'media_url', null],
      // Or written long before and come within the day (471).
      [
        'or',
        'created_at.gte.2026-12-06T15:00:00.000Z,received_late_at.gte.2026-12-06T15:00:00.000Z',
      ],
      ['lte', 'created_at', '2026-12-07T14:59:00.000Z'],
      // Rows of one second (an album) end on the id, so no page boundary
      // passes one over.
      ['order', 'created_at', { ascending: false }],
      ['order', 'id', { ascending: true }],
      ['range', 0, RETRY_PAGE - 1],
    ]);
  });

  it('reads as before where the database has no received_late_at yet (471)', async () => {
    const answers: Parameters<typeof fakeDb>[0] = {
      messages: {
        data: null,
        error: {
          code: '42703',
          message: 'column messages.received_late_at does not exist',
        },
      } as Answer,
    };
    const { db, calls } = fakeDb(answers);
    const from = db.from.bind(db);
    db.from = ((table: string) => {
      if (calls.length > 0) answers.messages = { data: [row()], error: null };
      return from(table);
    }) as typeof db.from;
    await expect(findMissingInboundMedia(db, NOW)).resolves.toEqual({
      rows: [row()],
      complete: true,
    });
    const [, again] = calls;
    expect(JSON.stringify(again.filters)).not.toContain('received_late_at');
    expect(again.filters).toContainEqual([
      'gte',
      'created_at',
      '2026-12-06T15:00:00.000Z',
    ]);
  });

  it('never reads a message text: for a photo, a video or a voice note it is the caption', () => {
    expect(MISSING_MEDIA_COLUMNS).not.toContain('content_text');
    expect(MISSING_MEDIA_COLUMNS.split(', ')).toEqual([
      'id',
      'conversation_id',
      'channel_id',
      'message_id',
      'media_type',
      'created_at',
      'received_late_at',
    ]);
  });

  it('reads every row a page at a time when there are more than one page holds', async () => {
    const rows = manyRows(RETRY_PAGE + 30);
    const { db, calls } = fakeDb({ messages: { data: rows, error: null } });

    await expect(findMissingInboundMedia(db, NOW)).resolves.toEqual({
      rows,
      complete: true,
    });
    expect(calls.map((c) => c.filters.find((f) => f[0] === 'range'))).toEqual([
      ['range', 0, RETRY_PAGE - 1],
      ['range', RETRY_PAGE, 2 * RETRY_PAGE - 1],
    ]);
  });

  it('asks for the next page after a full one, and stops at a short one', async () => {
    const { db, calls } = fakeDb({
      messages: { data: manyRows(RETRY_PAGE), error: null },
    });
    await expect(findMissingInboundMedia(db, NOW)).resolves.toMatchObject({
      complete: true,
    });
    // The second page is empty: that is how the end is known.
    expect(calls).toHaveLength(2);
  });

  it('keeps a row once when it moves to the next page while the pages are read', async () => {
    const rows = manyRows(RETRY_PAGE + 30);
    // A message arriving late with an old time sorts in above the rest
    // between the two reads: the last row of the first page is read again
    // at the top of the second.
    const late = row({ id: 'late', message_id: 'wamid-late' });
    const { db } = fakeDb({
      messages: (n) => (n === 0 ? rows : [late, ...rows]),
    });

    const read = await findMissingInboundMedia(db, NOW);

    expect(read.rows.map((r) => r.id)).toEqual(rows.map((r) => r.id));
    expect(new Set(read.rows.map((r) => r.id)).size).toBe(read.rows.length);
  });

  it('stops at RETRY_SCAN rows and says it did not read them all', async () => {
    const rows = manyRows(RETRY_SCAN + 1);
    const { db, calls } = fakeDb({ messages: { data: rows, error: null } });

    const read = await findMissingInboundMedia(db, NOW);

    expect(read.complete).toBe(false);
    expect(read.rows).toEqual(rows.slice(0, RETRY_SCAN));
    expect(calls).toHaveLength(RETRY_SCAN / RETRY_PAGE);
  });

  it('says it read them all when the last page it may read is the last there is', async () => {
    const { db, calls } = fakeDb({
      messages: { data: manyRows(RETRY_SCAN - 1), error: null },
    });
    await expect(findMissingInboundMedia(db, NOW)).resolves.toMatchObject({
      complete: true,
    });
    expect(calls).toHaveLength(RETRY_SCAN / RETRY_PAGE);
  });

  it('throws when the read fails, so the pass is logged as failed', async () => {
    const { db } = fakeDb({
      messages: { data: null, error: { message: 'timeout' } },
    });
    await expect(findMissingInboundMedia(db, NOW)).rejects.toThrow(
      'messages: timeout'
    );
  });
});

describe('isRetryDue', () => {
  const MIN = 60_000;
  const HOUR = 60 * MIN;
  /** The arrival time of a message that is `ageMs` old at NOW. */
  const aged = (ageMs: number) => NOW - ageMs;

  it('leaves a message alone in its first minute and after a day', () => {
    expect(isRetryDue(aged(59_000), NOW, undefined)).toBe(false);
    expect(isRetryDue(aged(60_000), NOW, undefined)).toBe(true);
    expect(isRetryDue(aged(24 * HOUR), NOW, undefined)).toBe(true);
    expect(isRetryDue(aged(24 * HOUR + 1), NOW, undefined)).toBe(false);
  });

  it('tries on every pass in the first hour', () => {
    expect(retryGapMs(59 * MIN)).toBe(0);
    expect(isRetryDue(aged(40 * MIN), NOW, NOW - 5 * MIN)).toBe(true);
  });

  it('tries every half hour until the message is six hours old', () => {
    expect(retryGapMs(HOUR)).toBe(30 * MIN);
    expect(retryGapMs(6 * HOUR - 1)).toBe(30 * MIN);
    expect(isRetryDue(aged(2 * HOUR), NOW, NOW - 29 * MIN)).toBe(false);
    expect(isRetryDue(aged(2 * HOUR), NOW, NOW - 30 * MIN)).toBe(true);
  });

  it('tries every two hours after that', () => {
    expect(retryGapMs(6 * HOUR)).toBe(2 * HOUR);
    expect(isRetryDue(aged(10 * HOUR), NOW, NOW - 119 * MIN)).toBe(false);
    expect(isRetryDue(aged(10 * HOUR), NOW, NOW - 2 * HOUR)).toBe(true);
  });

  it('tries a row this process has not tried yet, whatever its age (after a restart)', () => {
    expect(isRetryDue(aged(10 * HOUR), NOW, undefined)).toBe(true);
  });

  it('is never due for a time that cannot be read', () => {
    expect(isRetryDue(Number.NaN, NOW, undefined)).toBe(false);
  });

  /** The passes, one every five minutes, on which a message is tried. */
  function triesOf(arrivedMs: number, untilMs: number): number[] {
    const tries: number[] = [];
    for (let at = arrivedMs + 5 * MIN; at <= untilMs; at += 5 * MIN) {
      if (isRetryDue(arrivedMs, at, tries.at(-1))) tries.push(at);
    }
    return tries;
  }

  it('asks on every pass through the half hour in which the files of 2026-12-07 turned up', () => {
    // Arrived 14:34. The gateway had nothing at 14:48 and both files at 15:04.
    const arrived = Date.parse('2026-12-07T14:34:00Z');
    const tries = triesOf(arrived, Date.parse('2026-12-07T15:09:00Z'));
    expect(tries.map((at) => new Date(at).toISOString().slice(11, 16))).toEqual(
      ['14:39', '14:44', '14:49', '14:54', '14:59', '15:04', '15:09']
    );
  });

  it('asks 30 times in all for a file that never comes, then stops', () => {
    expect(triesOf(NOW, NOW + 48 * HOUR)).toHaveLength(30);
  });
});

describe('retryInboundMedia', () => {
  it('stores a file the gateway has now, on the row only while it has none, and files it', async () => {
    const later = vi.fn().mockResolvedValue(undefined);
    h.fileInboundAttachment.mockResolvedValue(later);
    const { db, calls } = fakeDb({ conversations: CONVERSATIONS });

    const results = await retryInboundMedia(db, [row()]);

    expect(results).toEqual([
      {
        rowId: 'row-1',
        outcome: 'stored',
        fileSize: 4096,
        fileName: 'statement.pdf',
      },
    ]);
    expect(h.fetchInboundMessage).toHaveBeenCalledWith({
      channel: channel(),
      messageId: 'wamid-1',
    });
    // A link on the message is the file: no second lookup.
    expect(h.getMediaUrl).not.toHaveBeenCalled();
    expect(h.resolveInboundMediaUrl).toHaveBeenCalledWith(
      { id: 'wamid-1', media: inbound().media, timestamp: '1796741400' },
      channel(),
      { accountId: 'acct-1' }
    );
    const update = calls.find((c) => c.op === 'update');
    expect(update?.table).toBe('messages');
    expect(update?.patch).toEqual({ media_url: STORED });
    expect(update?.filters).toEqual([
      ['eq', 'id', 'row-1'],
      ['is', 'media_url', null],
      ['select', 'id'],
    ]);
    expect(h.fileInboundAttachment).toHaveBeenCalledWith({
      channel: channel(),
      accountId: 'acct-1',
      contactId: 'contact-1',
      conversationId: 'conv-1',
      messageRowId: 'row-1',
      message: inbound(),
      mediaUrl: STORED,
      mediaType: 'application/pdf',
      receivedAt: '2026-12-07T14:50:00.000Z',
    });
    expect(later).toHaveBeenCalledTimes(1);
  });

  it('asks for the media id when the message still carries no link, and lets the pipeline store it', async () => {
    const media = {
      ...inbound().media!,
      link: null,
      fileSize: null,
      mimeType: null,
    };
    h.fetchInboundMessage.mockResolvedValue(inbound({ media }));
    h.getMediaUrl.mockResolvedValue({
      url: LINK,
      mimeType: 'application/pdf',
      fileSize: 512,
    });
    const { db, calls } = fakeDb({ conversations: CONVERSATIONS });

    const results = await retryInboundMedia(db, [row({ media_type: null })]);

    expect(h.getMediaUrl).toHaveBeenCalledWith({
      channel: channel(),
      mediaId: 'media-1',
    });
    // The message goes to the pipeline as the gateway gave it: what is
    // stored for a file found by its id (a copy, or our proxy) is its call.
    expect(h.resolveInboundMediaUrl.mock.calls[0][0].media).toEqual(media);
    expect(results).toEqual([
      {
        rowId: 'row-1',
        outcome: 'stored',
        fileSize: 512,
        fileName: 'statement.pdf',
      },
    ]);
    // The type the row never had comes from the lookup.
    expect(calls.find((c) => c.op === 'update')?.patch).toEqual({
      media_url: STORED,
      media_type: 'application/pdf',
    });
  });

  it('leaves the row as it is when the gateway still has no file (2026-12-07)', async () => {
    h.fetchInboundMessage.mockResolvedValue(
      inbound({ media: { ...inbound().media!, link: null } })
    );
    h.getMediaUrl.mockRejectedValue(new Error('specified media not found'));
    const { db, calls } = fakeDb({ conversations: CONVERSATIONS });

    const results = await retryInboundMedia(db, [row()]);

    expect(results).toEqual([
      {
        rowId: 'row-1',
        outcome: 'no_file',
        fileSize: 4096,
        fileName: 'statement.pdf',
        reason: 'specified media not found',
      },
    ]);
    expect(h.resolveInboundMediaUrl).not.toHaveBeenCalled();
    expect(calls.some((c) => c.op === 'update')).toBe(false);
    expect(h.fileInboundAttachment).not.toHaveBeenCalled();
  });

  it('has no file to find when the message has neither a link nor a media id', async () => {
    h.fetchInboundMessage.mockResolvedValue(
      inbound({ media: { ...inbound().media!, link: null, id: null } })
    );
    const { db } = fakeDb({ conversations: CONVERSATIONS });
    await expect(retryInboundMedia(db, [row()])).resolves.toEqual([
      { rowId: 'row-1', outcome: 'no_file', fileName: 'statement.pdf' },
    ]);
    expect(h.getMediaUrl).not.toHaveBeenCalled();
  });

  it.each([
    ['the gateway no longer has the message', null],
    ['the gateway answers with another message', inbound({ id: 'wamid-2' })],
    ['the message is one the number sent itself', inbound({ fromMe: true })],
    ['the message has no attachment', inbound({ media: null })],
  ])('stores nothing when %s', async (_name, answer) => {
    h.fetchInboundMessage.mockResolvedValue(answer);
    const { db, calls } = fakeDb({ conversations: CONVERSATIONS });

    await expect(retryInboundMedia(db, [row()])).resolves.toEqual([
      { rowId: 'row-1', outcome: 'gone' },
    ]);
    expect(h.resolveInboundMediaUrl).not.toHaveBeenCalled();
    expect(calls.some((c) => c.op === 'update')).toBe(false);
  });

  it('does not ask the gateway for a row with no WhatsApp message id', async () => {
    const { db } = fakeDb({ conversations: CONVERSATIONS });
    await expect(
      retryInboundMedia(db, [row({ message_id: null })])
    ).resolves.toEqual([{ rowId: 'row-1', outcome: 'gone' }]);
    expect(h.fetchInboundMessage).not.toHaveBeenCalled();
  });

  it.each([
    ['the row names no number', row({ channel_id: null }), CONVERSATIONS],
    [
      'the number is no longer connected',
      row({ channel_id: 'ch-9' }),
      CONVERSATIONS,
    ],
    ['the chat is gone', row(), { data: [], error: null }],
  ])('never asks a gateway when %s', async (_name, r, conversations) => {
    const { db } = fakeDb({ conversations });
    await expect(retryInboundMedia(db, [r])).resolves.toEqual([
      { rowId: 'row-1', outcome: 'no_channel' },
    ]);
    expect(h.fetchInboundMessage).not.toHaveBeenCalled();
  });

  it('never uses a number that belongs to another workspace', async () => {
    h.loadChannels.mockResolvedValue([channel({ accountId: 'acct-2' })]);
    const { db } = fakeDb({ conversations: CONVERSATIONS });
    await expect(retryInboundMedia(db, [row()])).resolves.toEqual([
      { rowId: 'row-1', outcome: 'no_channel' },
    ]);
    expect(h.fetchInboundMessage).not.toHaveBeenCalled();
  });

  it('does not file a row that got its file from somewhere else meanwhile', async () => {
    const { db } = fakeDb({
      conversations: CONVERSATIONS,
      update: { data: [], error: null },
    });
    await expect(retryInboundMedia(db, [row()])).resolves.toEqual([
      {
        rowId: 'row-1',
        outcome: 'filled',
        fileSize: 4096,
        fileName: 'statement.pdf',
      },
    ]);
    expect(h.fileInboundAttachment).not.toHaveBeenCalled();
  });

  it('reports a file that could not be stored and leaves the row for the next pass', async () => {
    h.resolveInboundMediaUrl.mockResolvedValue(null);
    const { db, calls } = fakeDb({ conversations: CONVERSATIONS });
    await expect(retryInboundMedia(db, [row()])).resolves.toEqual([
      {
        rowId: 'row-1',
        outcome: 'failed',
        fileSize: 4096,
        fileName: 'statement.pdf',
        reason: 'the file could not be stored',
      },
    ]);
    expect(calls.some((c) => c.op === 'update')).toBe(false);
  });

  it('goes on to the next row when the gateway fails on one', async () => {
    h.fetchInboundMessage
      .mockRejectedValueOnce(new Error('gateway timeout'))
      .mockResolvedValueOnce(inbound({ id: 'wamid-2' }));
    const { db } = fakeDb({
      conversations: CONVERSATIONS,
      update: { data: [{ id: 'row-2' }], error: null },
    });

    const results = await retryInboundMedia(db, [
      row(),
      row({ id: 'row-2', message_id: 'wamid-2' }),
    ]);

    expect(results).toEqual([
      { rowId: 'row-1', outcome: 'failed', reason: 'gateway timeout' },
      {
        rowId: 'row-2',
        outcome: 'stored',
        fileSize: 4096,
        fileName: 'statement.pdf',
      },
    ]);
    // One workspace: its numbers are read once for both rows.
    expect(h.loadChannels).toHaveBeenCalledTimes(1);
  });

  it('reports a failed write as failed', async () => {
    const { db } = fakeDb({
      conversations: CONVERSATIONS,
      update: { data: null, error: { message: 'deadlock' } },
    });
    await expect(retryInboundMedia(db, [row()])).resolves.toEqual([
      {
        rowId: 'row-1',
        outcome: 'failed',
        reason: 'messages update: deadlock',
      },
    ]);
    expect(h.fileInboundAttachment).not.toHaveBeenCalled();
  });

  it('keeps the file on the row when filing fails', async () => {
    h.fileInboundAttachment.mockRejectedValue(new Error('rpc down'));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { db } = fakeDb({ conversations: CONVERSATIONS });
    await expect(retryInboundMedia(db, [row()])).resolves.toEqual([
      {
        rowId: 'row-1',
        outcome: 'stored',
        fileSize: 4096,
        fileName: 'statement.pdf',
      },
    ]);
    expect(log).toHaveBeenCalledWith(
      '[inbound-media-retry] row-1 has its file but was not filed:',
      'rpc down'
    );
    log.mockRestore();
  });

  it('uses the gateway link when the number keeps no copies', async () => {
    h.loadChannels.mockResolvedValue([channel({ mirrorInboundMedia: false })]);
    h.resolveInboundMediaUrl.mockResolvedValue(LINK);
    const { db, calls } = fakeDb({ conversations: CONVERSATIONS });
    await retryInboundMedia(db, [row()]);
    expect(h.resolveInboundMediaUrl.mock.calls[0][2]).toBeNull();
    expect(calls.find((c) => c.op === 'update')?.patch).toEqual({
      media_url: LINK,
    });
  });

  it('fills in the type when the row never had one', async () => {
    const { db, calls } = fakeDb({ conversations: CONVERSATIONS });
    await retryInboundMedia(db, [row({ media_type: null })]);
    expect(calls.find((c) => c.op === 'update')?.patch).toEqual({
      media_url: STORED,
      media_type: 'application/pdf',
    });
    expect(h.fileInboundAttachment.mock.calls[0][0].mediaType).toBe(
      'application/pdf'
    );
  });

  it('only says what the gateway has in a dry run', async () => {
    const { db, calls } = fakeDb({ conversations: CONVERSATIONS });
    await expect(
      retryInboundMedia(db, [row()], { dryRun: true })
    ).resolves.toEqual([
      {
        rowId: 'row-1',
        outcome: 'available',
        fileSize: 4096,
        fileName: 'statement.pdf',
      },
    ]);
    expect(h.resolveInboundMediaUrl).not.toHaveBeenCalled();
    expect(calls.some((c) => c.op === 'update')).toBe(false);
    expect(h.fileInboundAttachment).not.toHaveBeenCalled();
  });

  it('starts no row once its time is up', async () => {
    const { db } = fakeDb({ conversations: CONVERSATIONS });
    await expect(
      retryInboundMedia(db, [row()], { deadline: Date.now() - 1 })
    ).resolves.toEqual([]);
    expect(h.fetchInboundMessage).not.toHaveBeenCalled();
  });

  it('reads nothing when there is no row', async () => {
    const { db, calls } = fakeDb({});
    await expect(retryInboundMedia(db, [])).resolves.toEqual([]);
    expect(calls).toEqual([]);
    expect(h.loadChannels).not.toHaveBeenCalled();
  });
});

describe('runInboundMediaRetry', () => {
  const MIN = 60_000;

  // A pass stops starting rows 45 s after it began, by the real clock.
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  /** The gateway knows every message and has no file for any of them. */
  function gatewayHasNoFile() {
    h.fetchInboundMessage.mockImplementation(
      async ({ messageId }: { messageId: string }) =>
        inbound({
          id: messageId,
          media: {
            id: 'media-1',
            link: null,
            mimeType: 'application/pdf',
            filename: 'statement.pdf',
            fileSize: 4096,
          },
        })
    );
    h.getMediaUrl.mockRejectedValue(new Error('specified media not found'));
  }

  it('goes by when a message came, not by when it was written', async () => {
    const written = '2026-12-03T09:00:00.000Z';
    const { db } = fakeDb({
      messages: {
        data: [
          row({
            created_at: written,
            received_late_at: '2026-12-07T14:50:00Z',
          }),
          row({ id: 'row-2', message_id: 'wamid-2', created_at: written }),
        ],
        error: null,
      },
      conversations: CONVERSATIONS,
    });
    const summary = await runInboundMediaRetry(db, NOW, new Map());
    expect(summary.results.map((r) => r.rowId)).toEqual(['row-1']);
  });

  it('tries what is due and counts what was stored', async () => {
    h.fetchInboundMessage
      .mockResolvedValueOnce(inbound())
      .mockResolvedValueOnce(null);
    const { db } = fakeDb({
      messages: {
        data: [row(), row({ id: 'row-2', message_id: 'wamid-2' })],
        error: null,
      },
      conversations: CONVERSATIONS,
    });

    const summary = await runInboundMediaRetry(db, NOW, new Map());

    expect(summary).toEqual({
      found: 2,
      tried: 2,
      stored: 1,
      results: [
        {
          rowId: 'row-1',
          outcome: 'stored',
          fileSize: 4096,
          fileName: 'statement.pdf',
        },
        { rowId: 'row-2', outcome: 'gone' },
      ],
    });
    expect(RETRY_BUDGET_MS).toBeLessThan(60_000);
  });

  it('keeps at a young message on every pass and spaces out an older one', async () => {
    gatewayHasNoFile();
    const young = row(); // 10 minutes old at NOW
    const older = row({
      id: 'row-2',
      message_id: 'wamid-2',
      created_at: '2026-12-07T13:00:00.000Z', // 2 hours old at NOW
    });
    const { db } = fakeDb({
      messages: { data: [young, older], error: null },
      conversations: CONVERSATIONS,
    });
    const tried = new Map<string, number>();
    const triedIn = async (atMs: number) =>
      (await runInboundMediaRetry(db, atMs, tried)).results.map((r) => r.rowId);

    await expect(triedIn(NOW)).resolves.toEqual(['row-1', 'row-2']);
    await expect(triedIn(NOW + 5 * MIN)).resolves.toEqual(['row-1']);
    await expect(triedIn(NOW + 25 * MIN)).resolves.toEqual(['row-1']);
    // Half an hour after its last try the older one is due again, and
    // goes first: it has waited longest.
    await expect(triedIn(NOW + 30 * MIN)).resolves.toEqual(['row-2', 'row-1']);
  });

  it('does not ask again about a message the gateway no longer has', async () => {
    h.fetchInboundMessage.mockResolvedValue(null);
    const { db } = fakeDb({
      messages: { data: [row()], error: null },
      conversations: CONVERSATIONS,
    });
    const tried = new Map<string, number>();

    const first = await runInboundMediaRetry(db, NOW, tried);
    const second = await runInboundMediaRetry(db, NOW + 5 * MIN, tried);

    expect(first.results).toEqual([{ rowId: 'row-1', outcome: 'gone' }]);
    expect(second).toMatchObject({ found: 1, tried: 0, results: [] });
    expect(h.fetchInboundMessage).toHaveBeenCalledTimes(1);
  });

  it('forgets a row once it is no longer missing its file', async () => {
    gatewayHasNoFile();
    const tried = new Map<string, number>();
    await runInboundMediaRetry(
      fakeDb({
        messages: { data: [row()], error: null },
        conversations: CONVERSATIONS,
      }).db,
      NOW,
      tried
    );
    expect([...tried.keys()]).toEqual(['row-1']);

    await runInboundMediaRetry(fakeDb({}).db, NOW + 5 * MIN, tried);
    expect(tried.size).toBe(0);
  });

  it('takes the rows not tried yet first when more are due than one pass takes', async () => {
    gatewayHasNoFile();
    const rows = Array.from({ length: RETRY_BATCH + 5 }, (_, i) =>
      row({ id: `row-${i}`, message_id: `wamid-${i}` })
    );
    const { db } = fakeDb({
      messages: { data: rows, error: null },
      conversations: CONVERSATIONS,
    });
    const tried = new Map<string, number>();

    const first = await runInboundMediaRetry(db, NOW, tried);
    const second = await runInboundMediaRetry(db, NOW + 5 * MIN, tried);

    expect(first.results.map((r) => r.rowId)).toEqual(
      rows.slice(0, RETRY_BATCH).map((r) => r.id)
    );
    expect(second.results).toHaveLength(RETRY_BATCH);
    expect(second.results.slice(0, 5).map((r) => r.rowId)).toEqual(
      rows.slice(RETRY_BATCH).map((r) => r.id)
    );
  });

  it('leaves what was tried as it was when the pass fails, so the next one tries again', async () => {
    const tried = new Map<string, number>([['row-1', NOW - 2 * 60 * MIN]]);
    const { db } = fakeDb({
      messages: { data: [row()], error: null },
      conversations: { data: null, error: { message: 'timeout' } },
    });
    await expect(runInboundMediaRetry(db, NOW, tried)).rejects.toThrow(
      'conversations: timeout'
    );
    expect(tried.get('row-1')).toBe(NOW - 2 * 60 * MIN);
  });

  it('gives every row its turn over successive passes, past the first page too, the one tried longest ago first', async () => {
    gatewayHasNoFile();
    const rows = manyRows(RETRY_PAGE + 30);
    const ids = rows.map((r) => r.id);
    const { db } = fakeDb({
      messages: { data: rows, error: null },
      conversations: CONVERSATIONS,
    });
    const tried = new Map<string, number>();

    // One pass every five minutes; the rows stay under an hour old, so
    // every one of them is due on every pass.
    const passes = Math.ceil(rows.length / RETRY_BATCH);
    const triedIn: string[][] = [];
    for (let i = 0; i < passes; i++) {
      const summary = await runInboundMediaRetry(db, NOW + i * 5 * MIN, tried);
      expect(summary.found).toBe(rows.length);
      triedIn.push(summary.results.map((r) => r.rowId));
    }

    // Rows never tried go before any other, in the order they were read.
    expect(triedIn.slice(0, -1).flat()).toEqual(
      ids.slice(0, (passes - 1) * RETRY_BATCH)
    );
    // The last pass takes the rest, then the ones tried longest ago.
    const rest = ids.slice((passes - 1) * RETRY_BATCH);
    expect(triedIn.at(-1)).toEqual([
      ...rest,
      ...ids.slice(0, RETRY_BATCH - rest.length),
    ]);
    expect(new Set(triedIn.flat())).toEqual(new Set(ids));
  });

  it('forgets nothing, and says so once, when the read stops at its ceiling', async () => {
    gatewayHasNoFile();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      // Tried on an earlier pass; past the ceiling now, not gone.
      const tried = new Map<string, number>([['row-past', NOW - 10 * MIN]]);
      const { db } = fakeDb({
        messages: { data: manyRows(RETRY_SCAN + 1), error: null },
        conversations: CONVERSATIONS,
      });

      const summary = await runInboundMediaRetry(db, NOW, tried);

      expect(summary).toMatchObject({ found: RETRY_SCAN, tried: RETRY_BATCH });
      expect(tried.get('row-past')).toBe(NOW - 10 * MIN);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toBe(
        `[inbound-media-retry] more than ${RETRY_SCAN} messages of the last day have no file: only the newest ${RETRY_SCAN} are looked at`
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('forgets a row no longer read when the read is complete, and keeps a gone row on the second page marked', async () => {
    const rows = manyRows(RETRY_PAGE + 30);
    const goneRow = rows[RETRY_PAGE + 10];
    h.fetchInboundMessage.mockResolvedValue(null);
    const tried = new Map<string, number>();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      // First pass: the gateway no longer has this message.
      await runInboundMediaRetry(
        fakeDb({
          messages: { data: [goneRow], error: null },
          conversations: CONVERSATIONS,
        }).db,
        NOW,
        tried
      );
      expect(tried.get(goneRow.id)).toBe(Number.POSITIVE_INFINITY);
      // A row tried before that has its file now: no longer read.
      tried.set('row-filled', NOW);
      h.fetchInboundMessage.mockClear();
      gatewayHasNoFile();

      const { db, calls } = fakeDb({
        messages: { data: rows, error: null },
        conversations: CONVERSATIONS,
      });
      const summary = await runInboundMediaRetry(db, NOW + 5 * MIN, tried);

      expect(
        calls.filter((c) => c.table === 'messages' && c.op === 'select')
      ).toHaveLength(2);
      expect(summary.found).toBe(rows.length);
      expect(tried.has('row-filled')).toBe(false);
      expect(tried.get(goneRow.id)).toBe(Number.POSITIVE_INFINITY);
      expect(h.fetchInboundMessage).not.toHaveBeenCalledWith(
        expect.objectContaining({ messageId: goneRow.message_id })
      );
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});

describe('retryReportLine', () => {
  const r = row({
    id: '0f3c9a12-7b5e-4c1d-9e2a-5d6f7a8b9c0d',
    media_type: 'application/pdf',
    created_at: '2026-12-07T14:50:00.123Z',
  });
  const stored = {
    rowId: r.id,
    outcome: 'stored' as const,
    fileSize: 4096,
    fileName: 'statement.pdf',
  };

  it('names the file only for the one customer asked about, and only when the gateway gave a name', () => {
    expect(retryReportLine(r, stored, true)).toBe(
      '0f3c9a12 2026-12-07T14:50:00Z application/pdf "statement.pdf": stored, and filed if it is a document or photo, 4096 bytes'
    );
    expect(retryReportLine(r, stored, false)).toBe(
      '0f3c9a12 2026-12-07T14:50:00Z application/pdf: stored, and filed if it is a document or photo, 4096 bytes'
    );
    expect(retryReportLine(r, { ...stored, fileName: null }, true)).toBe(
      '0f3c9a12 2026-12-07T14:50:00Z application/pdf: stored, and filed if it is a document or photo, 4096 bytes'
    );
    expect(retryReportLine(r, { ...stored, fileName: undefined }, true)).toBe(
      '0f3c9a12 2026-12-07T14:50:00Z application/pdf: stored, and filed if it is a document or photo, 4096 bytes'
    );
  });

  it('never prints a message text, even from a row that carries one', () => {
    const withCaption = {
      ...r,
      media_type: 'image/jpeg',
      content_text: 'my salary slip, please keep it private',
    } as MissingMediaRow;
    for (const showName of [true, false]) {
      const line = retryReportLine(
        withCaption,
        { ...stored, fileName: null },
        showName
      );
      expect(line).not.toContain('salary');
      expect(line).toBe(
        '0f3c9a12 2026-12-07T14:50:00Z image/jpeg: stored, and filed if it is a document or photo, 4096 bytes'
      );
    }
  });

  it('keeps a file name to one bounded line', () => {
    const line = retryReportLine(
      r,
      { ...stored, fileName: `a\nb${'x'.repeat(200)}.pdf` },
      true
    );
    expect(line).not.toContain('\n');
    expect(line).toContain(`"a\\nb${'x'.repeat(76)}…"`);
  });

  it('says "unknown type" for a row with no type, gives the reason in brackets, and the size only when it is a number', () => {
    expect(
      retryReportLine(
        row({ media_type: null }),
        {
          rowId: 'row-1',
          outcome: 'no_file',
          fileSize: null,
          reason: 'specified media not found',
        },
        true
      )
    ).toBe(
      'row-1 2026-12-07T14:50:00Z unknown type: Whapi still has no file for it (specified media not found)'
    );
    expect(
      retryReportLine(
        row(),
        { rowId: 'row-1', outcome: 'failed', fileSize: 0, reason: 'x' },
        false
      )
    ).toBe(
      'row-1 2026-12-07T14:50:00Z application/pdf: failed; try again (x), 0 bytes'
    );
  });

  it.each([
    ['stored', 'stored, and filed if it is a document or photo'],
    ['available', 'Whapi has the file now; --apply would store it'],
    ['no_file', 'Whapi still has no file for it'],
    ['gone', 'Whapi no longer has the message'],
    ['no_channel', 'its Whapi number is no longer connected'],
    ['filled', 'has a file already; left alone'],
    ['failed', 'failed; try again'],
  ] as const)('words the outcome %s', (outcome, words) => {
    expect(retryReportLine(row(), { rowId: 'row-1', outcome }, false)).toBe(
      `row-1 2026-12-07T14:50:00Z application/pdf: ${words}`
    );
  });
});
