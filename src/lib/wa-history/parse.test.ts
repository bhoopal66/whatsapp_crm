import { describe, expect, it } from 'vitest';

import {
  jidMatchesPhone,
  kindOf,
  mediaEntryFor,
  parseChatJson,
  WaHistoryParseError,
} from './parse';

const PHONE = '966501234567';
const JID = `${PHONE}@s.whatsapp.net`;

/** Every attribute Message.to_json() writes (data_model.py 66e0161). */
function message(over: Record<string, unknown> = {}) {
  return {
    from_me: false,
    timestamp: 1_700_000_000,
    time: '22:13',
    media: false,
    key_id: 'KEY1',
    meta: false,
    data: 'hello',
    sender: null,
    safe: false,
    mime: null,
    message_type: 0,
    received_timestamp: '2023/11/14 22:13',
    read_timestamp: null,
    reply: null,
    quoted_data: null,
    caption: null,
    thumb: null,
    sticker: false,
    reactions: {},
    ...over,
  };
}

function chatJson(msgs: Record<string, unknown>, jid = JID) {
  return JSON.stringify({
    [jid]: { name: 'Customer', type: 'android', status: null, messages: msgs },
  });
}

const one = (m: Record<string, unknown>) =>
  parseChatJson(chatJson({ '1': m }), PHONE)[0]!.messages[0]!;

describe('parseChatJson losslessness', () => {
  it('keeps the exporter object verbatim in raw, every field', () => {
    const m = message({
      reply: 'Q1',
      quoted_data: 'earlier',
      reactions: { me: '👍' },
      future_field: { nested: [1, 2] },
    });
    const { row } = one(m);
    expect(row.raw).toEqual(m);
    expect(Object.keys(row.raw).sort()).toEqual(Object.keys(m).sort());
    expect(row.reply_to_key_id).toBe('Q1');
    expect(row.quoted_text).toBe('earlier');
    expect(row.reactions).toEqual({ me: '👍' });
  });

  it('keeps a 10,000-character multi-line body whole, newlines restored', () => {
    const line = 'x'.repeat(99);
    const text = Array.from({ length: 100 }, () => line).join('\n');
    expect(text.length).toBeGreaterThanOrEqual(9_999);
    const long = `${text}\n${'y'.repeat(10_000 - text.length - 1)}`;
    expect(long.length).toBe(10_000);
    const exported = long.replace(/\n/g, ' <br>');
    const { row } = one(message({ data: exported }));
    expect(row.body).toBe(long);
    expect(row.raw.data).toBe(exported);
  });

  it('normalises a millisecond timestamp', () => {
    const { row } = one(message({ timestamp: 1_700_000_000_123 }));
    expect(row.sent_at).toBe('2023-11-14T22:13:20.123Z');
    expect(one(message()).row.sent_at).toBe('2023-11-14T22:13:20.000Z');
  });

  it('never drops a message: an unknown type is other', () => {
    const { row } = one(message({ message_type: 99, data: null }));
    expect(row.kind).toBe('other');
  });

  it('refuses a message with no timestamp', () => {
    expect(() => one(message({ timestamp: null }))).toThrow(
      WaHistoryParseError
    );
  });
});

describe('kindOf', () => {
  const cases: [string, Record<string, unknown>, string][] = [
    ['text', {}, 'text'],
    ['deleted (type 15)', { message_type: 15 }, 'deleted'],
    ['deleted (meta)', { meta: true, data: 'Message deleted' }, 'deleted'],
    ['location', { message_type: 5, meta: true }, 'location'],
    ['live location', { message_type: 16 }, 'location'],
    [
      'vcard',
      { media: true, meta: true, mime: 'text/x-vcard', message_type: 4 },
      'contact',
    ],
    ['sticker', { media: true, sticker: true, mime: 'image/webp' }, 'sticker'],
    ['image', { media: true, mime: 'image/jpeg', message_type: 1 }, 'image'],
    ['video', { media: true, mime: 'video/mp4', message_type: 3 }, 'video'],
    ['gif', { media: true, mime: 'application/x', message_type: 13 }, 'video'],
    ['audio', { media: true, mime: 'audio/mpeg', message_type: 2 }, 'audio'],
    [
      'voice',
      { media: true, mime: 'audio/ogg; codecs=opus', message_type: 2 },
      'voice',
    ],
    [
      'document',
      { media: true, mime: 'application/pdf', message_type: 9 },
      'document',
    ],
    [
      'missing media',
      { media: true, meta: true, mime: 'media', data: 'The media is missing' },
      'other',
    ],
    [
      'system (missed call)',
      { meta: true, data: 'A voice call was missed', message_type: 8 },
      'system',
    ],
    ['unknown', { message_type: 42 }, 'other'],
  ];
  it.each(cases)('%s', (_n, over, kind) => {
    expect(kindOf(message(over))).toBe(kind);
  });
});

describe('media', () => {
  it('maps data to the zip entry and keeps the caption', () => {
    const { row, mediaEntry } = one(
      message({
        media: true,
        mime: 'image/jpeg',
        message_type: 1,
        data: 'Media/WhatsApp Images/IMG-1.jpg',
        caption: 'line1\nline2',
      })
    );
    expect(mediaEntry).toBe('media/Media/WhatsApp Images/IMG-1.jpg');
    expect(row.body).toBeNull();
    expect(row.caption).toBe('line1\nline2');
    expect(row.media_mime).toBe('image/jpeg');
    expect(row.media_name).toBe('IMG-1.jpg');
    expect(row.media_missing).toBe(false);
  });

  it('marks missing media and refuses a traversing path', () => {
    expect(
      one(
        message({
          media: true,
          meta: true,
          mime: 'media',
          data: 'The media is missing',
        })
      ).row.media_missing
    ).toBe(true);
    const bad = one(
      message({ media: true, mime: 'image/png', data: '../../etc/passwd' })
    );
    expect(bad.mediaEntry).toBeNull();
    expect(bad.row.media_missing).toBe(true);
    expect(mediaEntryFor('./a\\b.jpg')).toBe('media/a/b.jpg');
    expect(mediaEntryFor('/abs/x.jpg')).toBe('media/abs/x.jpg');
  });

  it('maps thumb to its zip entry like data, and refuses a traversing one', () => {
    const media = { media: true, mime: 'video/mp4', data: 'Video/V.mp4' };
    const withThumb = one(message({ ...media, thumb: './thumbnails\\T1.jpg' }));
    expect(withThumb.thumbEntry).toBe('media/thumbnails/T1.jpg');
    expect(withThumb.row.thumb_path).toBeNull();
    expect(withThumb.row.media_missing).toBe(false);
    expect(one(message({ ...media, thumb: '../x.jpg' })).thumbEntry).toBeNull();
    expect(one(message(media)).thumbEntry).toBeNull();
    expect(one(message({ ...media, thumb: '' })).thumbEntry).toBeNull();
  });
});

describe('contact cards', () => {
  const card = (href: string) =>
    message({
      media: true,
      meta: true,
      mime: 'text/x-vcard',
      message_type: 4,
      data:
        'This media include the following vCard file(s):<br>' +
        `<a href="${href}">John &amp; Sons</a>`,
    });

  it('takes the .vcf the sidecar bundled as the media entry', () => {
    const { row, mediaEntry } = one(card('vCards/42/JohnSons.vcf'));
    expect(mediaEntry).toBe('media/vCards/42/JohnSons.vcf');
    expect(row.kind).toBe('contact');
    expect(row.media_mime).toBe('text/x-vcard');
    expect(row.media_name).toBe('JohnSons.vcf');
    expect(row.media_missing).toBe(false);
    expect(row.raw.data).toContain('<a href=');
  });

  it('normalises like the sidecar and refuses anything outside vCards/', () => {
    expect(one(card('./vCards//42/A&amp;B.vcf')).mediaEntry).toBe(
      'media/vCards/42/A&B.vcf'
    );
    for (const bad of ['Media/x.vcf', 'vCards/../x.vcf', 'vCards/42/x.txt']) {
      const { row, mediaEntry } = one(card(bad));
      expect(mediaEntry).toBeNull();
      expect(row.media_missing).toBe(true);
    }
  });
});

describe('message identity', () => {
  it('keeps one key id with both from_me values apart', () => {
    const [chat] = parseChatJson(
      chatJson({
        '1': message({ key_id: 'SAME', from_me: false }),
        '2': message({ key_id: 'SAME', from_me: true }),
      }),
      PHONE
    );
    expect(chat!.messages.map((m) => [m.row.wa_key_id, m.row.from_me])).toEqual(
      [
        ['SAME', false],
        ['SAME', true],
      ]
    );
  });

  it('keeps merge_lid_chats\' "lid:" rename on the key id', () => {
    const [chat] = parseChatJson(
      chatJson({
        '7': message({ key_id: 'SAME' }),
        'lid:7': message({ key_id: 'SAME' }),
        'lid:lid:7': message({ key_id: 'SAME' }),
        'lid:8': message({ key_id: null }),
      }),
      PHONE
    );
    expect(chat!.messages.map((m) => m.row.wa_key_id)).toEqual([
      'SAME',
      'lid:SAME',
      'lid:lid:SAME',
      'lid:8',
    ]);
  });
});

describe('jid checks', () => {
  it('jidMatchesPhone accepts only the customer 1:1 jid', () => {
    expect(jidMatchesPhone(JID, PHONE)).toBe(true);
    expect(jidMatchesPhone(`${PHONE}@c.us`, PHONE)).toBe(true);
    expect(jidMatchesPhone(`${PHONE}-1600000000@g.us`, PHONE)).toBe(false);
    expect(jidMatchesPhone(`${PHONE}@g.us`, PHONE)).toBe(false);
    expect(jidMatchesPhone('966509999999@s.whatsapp.net', PHONE)).toBe(false);
    expect(jidMatchesPhone(`1${PHONE}@s.whatsapp.net`, PHONE)).toBe(false);
    expect(jidMatchesPhone(`${PHONE}:12@s.whatsapp.net`, PHONE)).toBe(false);
    expect(jidMatchesPhone('status@broadcast', PHONE)).toBe(false);
  });

  it('refuses chat.json holding any foreign jid', () => {
    const doc = JSON.stringify({
      [JID]: { messages: {} },
      '966509999999@s.whatsapp.net': { messages: {} },
    });
    try {
      parseChatJson(doc, PHONE);
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(WaHistoryParseError);
      expect((err as WaHistoryParseError).code).toBe('foreign_jid');
    }
  });

  it('refuses a document that is not the exporter shape', () => {
    expect(() => parseChatJson('[]', PHONE)).toThrow('bad_chat_json');
    expect(() => parseChatJson('{', PHONE)).toThrow('bad_chat_json');
    expect(() => parseChatJson(JSON.stringify({ [JID]: {} }), PHONE)).toThrow(
      'bad_chat_json'
    );
  });
});
