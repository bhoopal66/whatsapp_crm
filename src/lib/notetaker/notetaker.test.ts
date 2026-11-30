import { describe, expect, it, vi } from 'vitest';

import { meetLink, parseMeetCode } from './meet-link';
import { notesFromJson, notesToJson, parseNotes } from './notes';
import { fromVexaStatus, isLive } from './status';
import { clock, normalizeSegments, transcriptText } from './transcript';
import {
  checkVexa,
  getTranscript,
  sendBot,
  stopBot,
  vexaBaseUrl,
  VexaError,
} from './vexa';

describe('parseMeetCode', () => {
  it.each([
    ['https://meet.google.com/abc-defg-hij', 'abc-defg-hij'],
    ['meet.google.com/abc-defg-hij?authuser=1', 'abc-defg-hij'],
    ['  ABC-DEFG-HIJ ', 'abc-defg-hij'],
    ['abcdefghij', 'abc-defg-hij'],
  ])('%s -> %s', (input, code) => expect(parseMeetCode(input)).toBe(code));
  it.each([
    '',
    'https://zoom.us/j/123',
    'https://evil.example/meet.google.com/abc-defg-hij',
    'abc-defg-hi',
    'abc-defg-hij-k',
    'https://meet.google.com/lookup/xyz',
  ])('%s is not a Meet code', (input) =>
    expect(parseMeetCode(input)).toBeNull()
  );
  it('builds the link back', () => {
    expect(meetLink('abc-defg-hij')).toBe(
      'https://meet.google.com/abc-defg-hij'
    );
  });
});

describe('fromVexaStatus', () => {
  it('maps Vexa statuses, help in both spellings', () => {
    expect(fromVexaStatus('active')).toBe('active');
    expect(fromVexaStatus('needs_human_help')).toBe('needs_help');
    expect(fromVexaStatus('needs_help')).toBe('needs_help');
    expect(fromVexaStatus('COMPLETED')).toBe('completed');
    expect(fromVexaStatus('scheduled')).toBeNull();
    expect(fromVexaStatus(3)).toBeNull();
  });
  it('knows which are live', () => {
    expect(isLive('awaiting_admission')).toBe(true);
    expect(isLive('completed')).toBe(false);
  });
});

describe('transcript', () => {
  it('keeps speech in time order, each once, without Meet chat', () => {
    const segs = normalizeSegments([
      { segment_id: 'b', start: 12, end: 14, speaker: 'Sara', text: ' Sure ' },
      { segment_id: 'a', start: 2, end: 5, speaker: 'Ali', text: 'Hello' },
      { segment_id: 'a', start: 2, end: 5, speaker: 'Ali', text: 'Hello' },
      { start: 3, end: 4, text: 'hi all', source: 'chat' },
      { start: 6, text: '   ' },
      'junk',
    ]);
    expect(segs).toEqual([
      { start: 2, end: 5, speaker: 'Ali', text: 'Hello' },
      { start: 12, end: 14, speaker: 'Sara', text: 'Sure' },
    ]);
  });
  it('writes lines with times and cuts the middle of a long one', () => {
    expect(clock(65)).toBe('1:05');
    expect(clock(3725)).toBe('1:02:05');
    const segs = Array.from({ length: 50 }, (_, i) => ({
      start: i,
      end: i,
      speaker: null,
      text: `line ${i}`,
    }));
    const short = transcriptText(segs.slice(0, 1));
    expect(short).toBe('[0:00] Speaker: line 0');
    const cut = transcriptText(segs, 300);
    expect(cut.length).toBeLessThanOrEqual(340);
    expect(cut).toContain('left out');
    expect(cut.endsWith('line 49')).toBe(true);
  });
});

describe('parseNotes', () => {
  it('reads the JSON answer, wrapped or not', () => {
    const n = parseNotes(
      'Here:\n```json\n{"summary":"Agreed pricing.","key_points":["Rates"],"decisions":["Go ahead"],"action_items":[{"task":"Send offer","owner":"Ali","due":"Monday"},{"owner":"x"}]}\n```'
    );
    expect(n).toEqual({
      summary: 'Agreed pricing.',
      keyPoints: ['Rates'],
      decisions: ['Go ahead'],
      actionItems: [{ task: 'Send offer', owner: 'Ali', due: 'Monday' }],
    });
    expect(notesFromJson(notesToJson(n!))).toEqual(n);
  });
  it('answers null for nothing usable', () => {
    expect(parseNotes('no json here')).toBeNull();
    expect(parseNotes('{"summary":"","key_points":[]}')).toBeNull();
    expect(parseNotes('{bad json}')).toBeNull();
  });
});

describe('vexa client', () => {
  const server = { baseUrl: 'https://vexa.example.com:18056/', apiKey: 'k1' };
  const reply = (status: number, body?: unknown) =>
    vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(
      async () =>
        new Response(body === undefined ? null : JSON.stringify(body), {
          status,
        })
    );

  it('checks the base URL', () => {
    expect(vexaBaseUrl('https://vexa.example.com:18056/')).toBe(
      'https://vexa.example.com:18056'
    );
    expect(vexaBaseUrl('http://10.0.0.5:18056')).toBe('http://10.0.0.5:18056');
    expect(vexaBaseUrl('ftp://x')).toBeNull();
    expect(vexaBaseUrl('https://user:pw@x.example')).toBeNull();
    expect(vexaBaseUrl('not a url')).toBeNull();
  });

  it('sends a bot with the key and reads back its meeting id', async () => {
    const f = reply(201, { id: 42, status: 'requested' });
    const out = await sendBot(
      server,
      { code: 'abc-defg-hij', botName: 'Notetaker' },
      f as unknown as typeof fetch
    );
    expect(out).toEqual({ vexaMeetingId: 42, status: 'requested' });
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://vexa.example.com:18056/bots');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>)['X-API-Key']).toBe('k1');
    expect(JSON.parse(init.body as string)).toEqual({
      platform: 'google_meet',
      native_meeting_id: 'abc-defg-hij',
      bot_name: 'Notetaker',
    });
  });

  it('words the failures', async () => {
    for (const [status, code] of [
      [401, 'unauthorized'],
      [409, 'already_there'],
      [503, 'no_transcription'],
      [500, 'failed'],
    ] as const) {
      await expect(
        sendBot(
          server,
          { code: 'abc-defg-hij', botName: 'N' },
          reply(status, {}) as unknown as typeof fetch
        )
      ).rejects.toMatchObject({ code });
    }
    const down = vi.fn(async () => {
      throw new TypeError('fetch failed');
    });
    await expect(
      checkVexa(server, down as unknown as typeof fetch)
    ).rejects.toBeInstanceOf(VexaError);
  });

  it('reads a transcript by meeting id, else by code', async () => {
    const f = reply(200, {
      id: 42,
      status: 'completed',
      segments: [{ start: 1, end: 2, speaker: 'Ali', text: 'Hi' }],
    });
    const t = await getTranscript(
      server,
      { code: 'abc-defg-hij', vexaMeetingId: 42 },
      f as unknown as typeof fetch
    );
    expect(t.status).toBe('completed');
    expect(t.segments).toHaveLength(1);
    expect(f.mock.calls[0][0]).toBe(
      'https://vexa.example.com:18056/transcripts/by-id/42'
    );
    const g = reply(200, { segments: [] });
    await getTranscript(
      server,
      { code: 'abc-defg-hij', vexaMeetingId: null },
      g as unknown as typeof fetch
    );
    expect(g.mock.calls[0][0]).toBe(
      'https://vexa.example.com:18056/transcripts/google_meet/abc-defg-hij'
    );
    await expect(
      getTranscript(
        server,
        { code: 'abc-defg-hij', vexaMeetingId: null },
        reply(200, { nope: 1 }) as unknown as typeof fetch
      )
    ).rejects.toMatchObject({ code: 'bad_response' });
  });

  it('stops a bot; one already gone is fine', async () => {
    const f = reply(200, { status: 'stopping' });
    await stopBot(
      server,
      { code: 'abc-defg-hij' },
      f as unknown as typeof fetch
    );
    expect(f.mock.calls[0][0]).toBe(
      'https://vexa.example.com:18056/bots/google_meet/abc-defg-hij'
    );
    await expect(
      stopBot(
        server,
        { code: 'abc-defg-hij' },
        reply(404, {}) as unknown as typeof fetch
      )
    ).resolves.toBeUndefined();
  });
});
