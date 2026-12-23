import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import type { WhatsAppChannel } from './channels';
import { mirrorKey } from './mirror-inbound-media';
import {
  OpenWAError,
  downloadMedia,
  getChatHistory,
  getMediaUrl,
  toOpenWAMediaId,
  type OpenWAHistoryMessage,
} from './openwa-api';
import {
  PLACEHOLDER_PATTERN,
  historyContentType,
  isRetryableRecoveryError,
  parsePlaceholder,
  recoverChatMedia,
  recoveredCaption,
} from './personal-media-recovery';

vi.mock('./openwa-api', async (importOriginal) => {
  const real = await importOriginal<typeof import('./openwa-api')>();
  return { ...real, getChatHistory: vi.fn(), downloadMedia: vi.fn() };
});

const historyMock = vi.mocked(getChatHistory);
const downloadMock = vi.mocked(downloadMedia);

const CHAT = '971500000001@c.us';
const CONVERSATION = 'conv-1';
const CHANNEL = {
  id: 'chan-1',
  accountId: 'acct-1',
  provider: 'openwa',
  phoneNumberId: 'sess-1',
  accessToken: 'key-1',
  isPersonal: true,
} as WhatsAppChannel;

interface Row {
  id: string;
  conversation_id: string;
  channel_id: string;
  content_type: string;
  content_text: string | null;
  media_url: string | null;
  media_type: string | null;
  message_id: string;
  sender_type: string;
  created_at: string;
}

function row(id: string, text: string | null, over: Partial<Row> = {}): Row {
  return {
    id,
    conversation_id: CONVERSATION,
    channel_id: CHANNEL.id,
    content_type: 'text',
    content_text: text,
    media_url: null,
    media_type: null,
    message_id: `false_${CHAT}_${id.toUpperCase()}`,
    sender_type: 'agent',
    created_at: '2026-11-01T10:00:00.000Z',
    ...over,
  };
}

/** The columns each update was filtered on, in order. */
const updateFilters: string[][] = [];

/** Just the PostgREST surface the module uses, evaluated over `rows`. */
function fakeAdmin(rows: Row[]) {
  const from = (table: string) => {
    expect(table).toBe('messages');
    const filters: Array<(r: Row) => boolean> = [];
    const filterCols: string[] = [];
    let patch: Partial<Row> | null = null;
    let head = false;
    let order: { column: keyof Row; ascending: boolean } | null = null;
    let limit: number | null = null;
    const run = () => {
      let hit = rows.filter((r) => filters.every((f) => f(r)));
      if (patch) {
        updateFilters.push(filterCols);
        for (const r of hit) Object.assign(r, patch);
        return { data: hit.map((r) => ({ id: r.id })), error: null };
      }
      if (head) return { data: null, count: hit.length, error: null };
      if (order) {
        const { column, ascending } = order;
        hit = [...hit].sort(
          (a, b) =>
            String(a[column]).localeCompare(String(b[column])) *
            (ascending ? 1 : -1)
        );
      }
      if (limit !== null) hit = hit.slice(0, limit);
      return { data: hit.map((r) => ({ ...r })), error: null };
    };
    const field = (r: Row, c: string) => r[c as keyof Row];
    const builder = {
      select(_cols: string, opts?: { head?: boolean }) {
        if (!patch) head = !!opts?.head;
        return builder;
      },
      update(p: Partial<Row>) {
        patch = p;
        return builder;
      },
      eq(c: string, v: unknown) {
        filterCols.push(c);
        filters.push((r) => field(r, c) === v);
        return builder;
      },
      is(c: string, v: unknown) {
        filterCols.push(c);
        filters.push((r) => field(r, c) === v);
        return builder;
      },
      in(c: string, vs: unknown[]) {
        filters.push((r) => vs.includes(field(r, c)));
        return builder;
      },
      gte(c: string, v: string) {
        filters.push((r) => String(field(r, c)) >= v);
        return builder;
      },
      filter(c: string, op: string, pattern: string) {
        expect(op).toBe('match');
        const re = new RegExp(pattern);
        filters.push((r) => {
          const value = field(r, c);
          return typeof value === 'string' && re.test(value);
        });
        return builder;
      },
      order(c: keyof Row, opts: { ascending: boolean }) {
        order = { column: c, ascending: opts.ascending };
        return builder;
      },
      limit(n: number) {
        limit = n;
        return builder;
      },
      then<T>(
        resolve: (v: ReturnType<typeof run>) => T,
        reject?: (e: unknown) => T
      ) {
        return Promise.resolve().then(run).then(resolve, reject);
      },
    };
    return builder;
  };
  return { from } as unknown as SupabaseClient;
}

function fakeStorage(
  opts: { refuse?: (body: Buffer) => boolean; onUpload?: () => void } = {}
) {
  const uploads: Array<{ path: string; body: Buffer; contentType: string }> =
    [];
  const storage = {
    from: () => ({
      async upload(
        path: string,
        body: Uint8Array | Buffer,
        o: { contentType: string }
      ) {
        opts.onUpload?.();
        const bytes = Buffer.from(body);
        if (opts.refuse?.(bytes)) return { error: { message: 'refused' } };
        uploads.push({ path, body: bytes, contentType: o.contentType });
        return { error: null };
      },
      getPublicUrl: (path: string) => ({
        data: {
          publicUrl: `https://sb.test/storage/v1/object/public/chat-media/${path}`,
        },
      }),
    }),
  };
  return { storage, uploads };
}

function b64(text: string): string {
  return Buffer.from(text).toString('base64');
}

function historyMsg(
  r: Row,
  type: string,
  media: OpenWAHistoryMessage['media'],
  body = ''
): OpenWAHistoryMessage {
  return { id: r.message_id, type, body, timestamp: 1_700_000_000, media };
}

function run(
  rows: Row[],
  storage: ReturnType<typeof fakeStorage>['storage'],
  liveSince: string | null = null,
  clock: { now?: () => number; deadline?: number } = {},
  historyLimit?: number
) {
  return recoverChatMedia({
    now: clock.now ?? (() => 0),
    deadline: clock.deadline ?? 600_000,
    admin: fakeAdmin(rows),
    channel: CHANNEL,
    chatId: CHAT,
    conversationId: CONVERSATION,
    liveSince,
    timeoutMs: 30_000,
    historyLimit,
    storage,
  });
}

beforeEach(() => {
  vi.stubEnv('OPENWA_URL', 'http://openwa.test:2785');
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  historyMock.mockReset();
  downloadMock.mockReset();
  updateFilters.length = 0;
});

describe('parsePlaceholder', () => {
  it('reads each label, its kind and its caption', () => {
    expect(parsePlaceholder('[photo]\nat the beach')).toEqual({
      label: '[photo]',
      contentType: 'image',
      caption: 'at the beach',
    });
    expect(parsePlaceholder('[photo] sent from phone')?.caption).toBe(
      'sent from phone'
    );
    expect(parsePlaceholder('[video]')).toEqual({
      label: '[video]',
      contentType: 'video',
      caption: null,
    });
    expect(parsePlaceholder('[document]\n')?.contentType).toBe('document');
    expect(parsePlaceholder('[audio]')?.contentType).toBe('audio');
    expect(parsePlaceholder('[voice note]')?.contentType).toBe('audio');
    expect(parsePlaceholder('[sticker]')?.contentType).toBe('image');
  });

  it('leaves any other text alone', () => {
    for (const text of [
      'hello',
      '[photo]graph',
      ' [photo]',
      '[location: Dubai Mall]',
      '[poll: lunch?]',
      '[call]',
      'see [photo]',
      '',
      null,
      undefined,
    ]) {
      expect(parsePlaceholder(text)).toBeNull();
    }
  });

  it('agrees with the database pattern', () => {
    const re = new RegExp(PLACEHOLDER_PATTERN);
    for (const text of [
      '[photo]',
      '[photo]\ncap',
      '[photo] cap',
      '[voice note]',
      '[sticker]',
      '[photo]graph',
      '[location]',
      'hi [video]',
    ]) {
      expect(re.test(text)).toBe(parsePlaceholder(text) !== null);
    }
  });
});

describe('historyContentType', () => {
  it('maps media types and nothing else', () => {
    expect(historyContentType('image')).toBe('image');
    expect(historyContentType('sticker')).toBe('image');
    expect(historyContentType('video')).toBe('video');
    expect(historyContentType('document')).toBe('document');
    expect(historyContentType('audio')).toBe('audio');
    expect(historyContentType('voice')).toBe('audio');
    for (const t of ['text', 'location', 'contact', 'poll', 'revoked', '']) {
      expect(historyContentType(t)).toBeNull();
    }
    expect(historyContentType(undefined)).toBeNull();
  });
});

describe('recoveredCaption', () => {
  it('prefers the gateway caption, then the stored one, then a file name', () => {
    const base = { label: '[photo]', contentType: 'image' as const };
    expect(
      recoveredCaption({
        ...base,
        gatewayBody: ' new ',
        placeholderCaption: 'old',
      })
    ).toBe('new');
    expect(
      recoveredCaption({ ...base, gatewayBody: '', placeholderCaption: 'old' })
    ).toBe('old');
    expect(recoveredCaption({ ...base, placeholderCaption: null })).toBeNull();
    expect(
      recoveredCaption({
        label: '[document]',
        contentType: 'document',
        placeholderCaption: null,
        fileName: 'invoice.pdf',
      })
    ).toBe('invoice.pdf');
    expect(
      recoveredCaption({
        label: '[voice note]',
        contentType: 'audio',
        gatewayBody: 'x',
        placeholderCaption: 'y',
      })
    ).toBeNull();
  });
});

describe('recoverChatMedia', () => {
  it('fills photo, document and voice note from the history read', async () => {
    const photo = row('p1', '[photo]\nold caption');
    const ownSend = row('p2', '[photo] from my phone', {
      message_id: `true_${CHAT}_P2`,
    });
    const doc = row('d1', '[document]');
    const voice = row('v1', '[voice note]');
    const rows = [photo, ownSend, doc, voice];
    historyMock.mockResolvedValueOnce([
      { id: 'other', type: 'text', body: 'hi' },
      historyMsg(
        photo,
        'image',
        { mimetype: 'image/jpeg', data: b64('JPEG1') },
        'new caption'
      ),
      historyMsg(ownSend, 'image', {
        mimetype: 'image/jpeg',
        data: b64('JPEG2'),
      }),
      historyMsg(doc, 'document', {
        mimetype: 'application/pdf',
        filename: 'invoice.pdf',
        data: b64('PDF'),
      }),
      historyMsg(voice, 'voice', {
        mimetype: 'audio/ogg; codecs=opus',
        data: b64('OGG'),
      }),
    ]);
    const { storage, uploads } = fakeStorage();

    const result = await run(rows, storage);

    expect(result).toEqual({ placeholders: 4, recovered: 4, unavailable: 0 });
    expect(historyMock).toHaveBeenCalledTimes(1);
    const call = historyMock.mock.calls[0][0];
    expect(call).toEqual({
      apiKey: 'key-1',
      sessionId: 'sess-1',
      chatId: CHAT,
      limit: 100,
      includeMedia: true,
      timeoutMs: 30_000,
    });
    expect(call.deep).toBeUndefined();

    expect(photo).toMatchObject({
      content_type: 'image',
      media_type: 'image/jpeg',
      content_text: 'new caption',
    });
    expect(photo.media_url).toContain(
      mirrorKey(toOpenWAMediaId(CHAT, photo.message_id))
    );
    expect(ownSend).toMatchObject({
      content_type: 'image',
      content_text: 'from my phone',
    });
    expect(doc).toMatchObject({
      content_type: 'document',
      media_type: 'application/pdf',
      content_text: 'invoice.pdf',
    });
    expect(doc.media_url).toMatch(/invoice\.pdf$/);
    expect(voice).toMatchObject({
      content_type: 'audio',
      media_type: 'audio/ogg; codecs=opus',
      content_text: null,
    });
    expect(uploads.map((u) => u.body.toString()).sort()).toEqual([
      'JPEG1',
      'JPEG2',
      'OGG',
      'PDF',
    ]);
    expect(downloadMock).not.toHaveBeenCalled();
  });

  it('falls back to the stored copy only for rows since liveSince', async () => {
    const liveSince = '2026-11-20T00:00:00.000Z';
    const fresh = row('f1', '[photo]\ncap', {
      created_at: '2026-11-25T08:00:00.000Z',
    });
    const old = row('o1', '[video]', {
      created_at: '2026-11-10T08:00:00.000Z',
    });
    const unread = row('u1', '[document] contract', {
      created_at: '2026-11-26T08:00:00.000Z',
    });
    historyMock.mockResolvedValueOnce([
      historyMsg(fresh, 'image', { mimetype: 'image/png', omitted: true }),
      historyMsg(old, 'video', { mimetype: 'video/mp4', omitted: true }),
    ]);
    downloadMock.mockImplementation(async ({ downloadUrl }) => ({
      buffer: Buffer.from(`STORED ${downloadUrl.length}`),
      contentType: downloadUrl.includes('F1') ? 'image/png' : 'application/pdf',
    }));
    const { storage } = fakeStorage();

    const result = await run([fresh, old, unread], storage, liveSince);

    expect(result).toEqual({ placeholders: 3, recovered: 2, unavailable: 1 });
    expect(downloadMock).toHaveBeenCalledTimes(2);
    for (const r of [fresh, unread]) {
      expect(downloadMock).toHaveBeenCalledWith(
        expect.objectContaining({
          apiKey: 'key-1',
          sessionId: 'sess-1',
          downloadUrl: getMediaUrl({
            sessionId: 'sess-1',
            mediaId: toOpenWAMediaId(CHAT, r.message_id),
          }).url,
        })
      );
    }
    expect(fresh).toMatchObject({
      content_type: 'image',
      media_type: 'image/png',
      content_text: 'cap',
    });
    expect(unread).toMatchObject({
      content_type: 'document',
      media_type: 'application/pdf',
      content_text: 'contract',
    });
    expect(old).toMatchObject({
      content_type: 'text',
      content_text: '[video]',
      media_url: null,
    });
  });

  it('tries no stored copy without liveSince', async () => {
    const omitted = row('o1', '[photo]');
    historyMock.mockResolvedValueOnce([
      historyMsg(omitted, 'image', { mimetype: 'image/jpeg', omitted: true }),
    ]);
    const result = await run([omitted], fakeStorage().storage, null);
    expect(result).toEqual({ placeholders: 1, recovered: 0, unavailable: 1 });
    expect(downloadMock).not.toHaveBeenCalled();
  });

  it('touches no row that is not a placeholder of this chat', async () => {
    const target = row('t1', '[photo]');
    const others = [
      row('n1', '[photo]graph'),
      row('n2', '[location: Dubai Mall]'),
      row('n3', 'hello'),
      row('n4', '[photo]', { conversation_id: 'conv-2' }),
      row('n5', '[photo]', { channel_id: 'chan-2' }),
      row('n6', '[photo]', { media_url: 'https://x.test/a.jpg' }),
      row('n7', '[photo]', { content_type: 'image' }),
    ];
    const before = others.map((r) => ({ ...r }));
    historyMock.mockResolvedValueOnce(
      [target, ...others].map((r) =>
        historyMsg(r, 'image', { mimetype: 'image/jpeg', data: b64('IMG') })
      )
    );
    const { storage, uploads } = fakeStorage();

    const result = await run([target, ...others], storage);

    expect(result).toEqual({ placeholders: 1, recovered: 1, unavailable: 0 });
    expect(uploads).toHaveLength(1);
    expect(others).toEqual(before);
  });

  it('calls no gateway when the chat has no placeholder', async () => {
    const result = await run(
      [row('n1', 'hello'), row('n2', '[location]')],
      fakeStorage().storage,
      '2026-01-01T00:00:00.000Z'
    );
    expect(result).toEqual({ placeholders: 0, recovered: 0, unavailable: 0 });
    expect(historyMock).not.toHaveBeenCalled();
    expect(downloadMock).not.toHaveBeenCalled();
  });

  it('does not overwrite a row filled while its file was stored', async () => {
    const r = row('c1', '[photo]\ncap');
    historyMock.mockResolvedValueOnce([
      historyMsg(r, 'image', { mimetype: 'image/jpeg', data: b64('IMG') }),
    ]);
    const { storage } = fakeStorage({
      onUpload: () => {
        r.media_url = 'https://x.test/filled-meanwhile.jpg';
      },
    });

    const result = await run([r], storage);

    expect(result).toEqual({ placeholders: 1, recovered: 0, unavailable: 0 });
    expect(r).toMatchObject({
      content_type: 'text',
      content_text: '[photo]\ncap',
      media_url: 'https://x.test/filled-meanwhile.jpg',
    });
  });

  it('compares and sets on the row, never on its text (a long caption is a 414)', async () => {
    const r = row('c2', `[photo]\n${'مرحبا '.repeat(800)}`);
    historyMock.mockResolvedValueOnce([
      historyMsg(r, 'image', { mimetype: 'image/jpeg', data: b64('IMG') }),
    ]);
    const result = await run([r], fakeStorage().storage);
    expect(result.recovered).toBe(1);
    expect(updateFilters).toEqual([['id', 'content_type', 'media_url']]);
  });

  it('stops before the next file when the deadline is near, and says partial', async () => {
    const first = row('a1', '[photo]', {
      created_at: '2026-11-25T09:00:00.000Z',
    });
    const second = row('a2', '[video]', {
      created_at: '2026-11-25T08:00:00.000Z',
    });
    historyMock.mockResolvedValueOnce([
      historyMsg(first, 'image', { mimetype: 'image/jpeg', data: b64('ONE') }),
      historyMsg(second, 'video', { mimetype: 'video/mp4', data: b64('TWO') }),
    ]);
    let t = 0;
    const { storage, uploads } = fakeStorage({
      // The first upload leaves 4 s: inside the 5 s margin.
      onUpload: () => {
        t = 36_000;
      },
    });

    const result = await run([first, second], storage, '2026-11-01T00:00:00Z', {
      now: () => t,
      deadline: 40_000,
    });

    expect(result).toEqual({
      placeholders: 2,
      recovered: 1,
      unavailable: 0,
      partial: true,
    });
    expect(uploads).toHaveLength(1);
    expect(second).toMatchObject({ content_type: 'text', media_url: null });
    // Phase 2 never starts on a partial call.
    expect(downloadMock).not.toHaveBeenCalled();
  });

  it('leaves room after the history read, and skips a read with no room', async () => {
    const r = row('h1', '[photo]');
    historyMock.mockResolvedValue([]);
    await run([r], fakeStorage().storage, null, {
      now: () => 0,
      deadline: 25_000,
    });
    expect(historyMock.mock.calls[0][0].timeoutMs).toBe(15_000);

    historyMock.mockClear();
    const result = await run([r], fakeStorage().storage, null, {
      now: () => 0,
      deadline: 14_000,
    });
    expect(historyMock).not.toHaveBeenCalled();
    expect(result).toEqual({
      placeholders: 1,
      recovered: 0,
      unavailable: 0,
      partial: true,
    });
  });

  it('bounds a stored-copy download by the time left', async () => {
    const r = row('s1', '[photo]', { created_at: '2026-11-25T00:00:00.000Z' });
    let t = 0;
    historyMock.mockImplementation(async () => {
      t = 28_000; // 12 s left after the read
      return [];
    });
    downloadMock.mockResolvedValue({
      buffer: Buffer.from('IMG'),
      contentType: 'image/jpeg',
    });
    const timeout = vi.spyOn(AbortSignal, 'timeout');

    const result = await run(
      [r],
      fakeStorage().storage,
      '2026-11-20T00:00:00.000Z',
      { now: () => t, deadline: 40_000 }
    );

    expect(result.recovered).toBe(1);
    expect(downloadMock).toHaveBeenCalledTimes(1);
    const signal = downloadMock.mock.calls[0][0].signal;
    expect(signal).toBeDefined();
    expect(timeout).toHaveBeenCalledWith(7_000);
    expect(timeout.mock.results.at(-1)?.value).toBe(signal);
  });

  it('starts no stored-copy download without room for one', async () => {
    const r = row('s1', '[photo]', { created_at: '2026-11-25T00:00:00.000Z' });
    let t = 0;
    historyMock.mockImplementation(async () => {
      t = 31_000; // 9 s left: under margin + the least download
      return [];
    });
    const result = await run(
      [r],
      fakeStorage().storage,
      '2026-11-20T00:00:00.000Z',
      { now: () => t, deadline: 40_000 }
    );
    expect(downloadMock).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      recovered: 0,
      unavailable: 0,
      partial: true,
    });
  });

  it('tries the stored copy for phone sends only, never a customer row', async () => {
    const customer = row('c1', '[photo]', {
      sender_type: 'customer',
      created_at: '2026-11-25T00:00:00.000Z',
    });
    historyMock.mockResolvedValueOnce([]);
    const result = await run(
      [customer],
      fakeStorage().storage,
      '2026-11-20T00:00:00.000Z'
    );
    expect(downloadMock).not.toHaveBeenCalled();
    expect(result).toEqual({ placeholders: 1, recovered: 0, unavailable: 0 });
    expect(customer).toMatchObject({ content_type: 'text', media_url: null });
  });

  it('counts a file that cannot be stored and still stores the rest', async () => {
    const bad = row('b1', '[photo]');
    const good = row('g1', '[video]');
    historyMock.mockResolvedValueOnce([
      historyMsg(bad, 'image', { mimetype: 'image/jpeg', data: b64('BAD') }),
      historyMsg(good, 'video', { mimetype: 'video/mp4', data: b64('GOOD') }),
    ]);
    const { storage } = fakeStorage({
      refuse: (body) => body.toString() === 'BAD',
    });

    const result = await run([bad, good], storage);

    expect(result).toEqual({ placeholders: 2, recovered: 1, unavailable: 1 });
    expect(bad).toMatchObject({ content_type: 'text', media_url: null });
    expect(good).toMatchObject({
      content_type: 'video',
      media_type: 'video/mp4',
    });
  });

  it('counts a failed stored-copy download as unavailable', async () => {
    const r = row('s1', '[photo]', { created_at: '2026-11-25T00:00:00.000Z' });
    historyMock.mockResolvedValueOnce([]);
    downloadMock.mockRejectedValueOnce(new OpenWAError('gone', 404));
    const result = await run(
      [r],
      fakeStorage().storage,
      '2026-11-20T00:00:00.000Z'
    );
    expect(result).toEqual({ placeholders: 1, recovered: 0, unavailable: 1 });
  });

  it('stops at the gateway’s request limit: it is no file’s fault', async () => {
    const at = { created_at: '2026-11-25T00:00:00.000Z' };
    historyMock.mockResolvedValue([]);
    const refusal = new OpenWAError(
      'ThrottlerException: Too Many Requests',
      429
    );
    downloadMock.mockRejectedValue(refusal);
    await expect(
      run(
        [row('s1', '[photo]', at), row('s2', '[photo]', at)],
        fakeStorage().storage,
        '2026-11-20T00:00:00.000Z'
      )
    ).rejects.toBe(refusal);
    expect(downloadMock).toHaveBeenCalledTimes(1);
  });

  it('reads the given history window, clamped to 1..100', async () => {
    historyMock.mockResolvedValue([]);
    const limits: Array<[number | undefined, number]> = [
      [undefined, 100],
      [40, 40],
      [15, 15],
      [0, 1],
      [-5, 1],
      [500, 100],
      [2.7, 2],
      [Number.NaN, 100],
    ];
    for (const [given] of limits) {
      await run([row('w1', '[photo]')], fakeStorage().storage, null, {}, given);
    }
    expect(historyMock.mock.calls.map((c) => c[0].limit)).toEqual(
      limits.map(([, sent]) => sent)
    );
  });

  it('throws a classifiable error when the history read fails', async () => {
    const r = row('h1', '[photo]');
    historyMock.mockRejectedValueOnce(new OpenWAError('timeout', 503));
    const timedOut = await run([r], fakeStorage().storage).catch((e) => e);
    expect(timedOut).toBeInstanceOf(OpenWAError);
    expect(isRetryableRecoveryError(timedOut)).toBe(true);

    historyMock.mockRejectedValueOnce(new OpenWAError('bad key', 401));
    const refused = await run([r], fakeStorage().storage).catch((e) => e);
    expect(isRetryableRecoveryError(refused)).toBe(false);
    expect(r.content_text).toBe('[photo]');
  });
});
