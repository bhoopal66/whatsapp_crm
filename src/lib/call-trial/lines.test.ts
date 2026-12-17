import { describe, expect, it } from 'vitest';

import {
  countWords,
  languageCode,
  linesToText,
  readLines,
  readSpeech,
} from './lines';

const piece = (
  speaker_id: string | null,
  start: number,
  end: number,
  text: string
) => ({ speaker_id, start, end, text });

describe('readSpeech', () => {
  it('numbers the speakers in the order heard and joins one turn', () => {
    const got = readSpeech({
      text: 'whole',
      language: 'english',
      duration: 61.234,
      speaker_segments: [
        piece('SPEAKER_01', 0, 2, 'Good morning,'),
        piece('SPEAKER_01', 2.4, 4, 'this is Taamul.'),
        piece('SPEAKER_00', 4.5, 6, 'Yes, hello.'),
        piece('SPEAKER_01', 9, 10, 'Do you have a minute?'),
      ],
    });
    expect(got.lines).toEqual([
      { s: 1, a: 0, b: 4, t: 'Good morning, this is Taamul.' },
      { s: 2, a: 4.5, b: 6, t: 'Yes, hello.' },
      { s: 1, a: 9, b: 10, t: 'Do you have a minute?' },
    ]);
    expect(got).toMatchObject({
      language: 'en',
      seconds: 61.23,
      speakers: 2,
      words: 12,
    });
  });

  it('keeps a pause of the same speaker as a new turn', () => {
    const got = readSpeech({
      speaker_segments: [
        piece('a', 0, 1, 'One moment.'),
        piece('a', 2.6, 3, 'Here it is.'),
      ],
    });
    expect(got.lines).toHaveLength(2);
  });

  it('reads the words of a segment that carries no text', () => {
    const got = readSpeech({
      speaker_segments: [
        {
          speaker_id: 'a',
          start: 0,
          end: 1,
          words: [{ word: 'Salam' }, { word: 'alaikum' }],
        },
      ],
    });
    expect(got.lines[0].t).toBe('Salam alaikum');
  });

  it('falls back to segments, then to the whole text', () => {
    expect(
      readSpeech({
        text: 'whole',
        segments: [{ start: 1, end: 2, text: ' a piece ' }],
      }).lines
    ).toEqual([{ s: null, a: 1, b: 2, t: 'a piece' }]);
    expect(readSpeech({ text: ' whole ', duration: 8 }).lines).toEqual([
      { s: null, a: 0, b: 8, t: 'whole' },
    ]);
  });

  it('reads a length written as text, and the last piece without one', () => {
    expect(readSpeech({ text: 'x', duration: '8.47' }).seconds).toBe(8.47);
    expect(
      readSpeech({ segments: [{ start: 0, end: 12.5, text: 'x' }] }).seconds
    ).toBe(12.5);
    expect(readSpeech({ text: '' }).seconds).toBeNull();
  });

  it('drops control and direction marks but keeps the joiners', () => {
    const got = readSpeech({
      text: 'a\u{202e}b\n\u{0}c \u{915}\u{94d}\u{200d}\u{937}',
    });
    expect(got.lines[0].t).toBe('a b c \u{915}\u{94d}\u{200d}\u{937}');
  });

  it.each([null, undefined, 'text', 3, [], { speaker_segments: 'x' }])(
    'answers nothing for %j',
    (v) => {
      expect(readSpeech(v)).toEqual({
        lines: [],
        language: null,
        seconds: null,
        speakers: 0,
        words: 0,
      });
    }
  );

  it('stops at its limits', () => {
    const many = Array.from({ length: 5000 }, (_, i) =>
      piece(`s${i % 2}`, i * 10, i * 10 + 1, 'word')
    );
    expect(readSpeech({ speaker_segments: many }).lines).toHaveLength(4000);
    expect(readSpeech({ text: 'x'.repeat(200_001) }).lines).toEqual([]);
  });
});

describe('languageCode', () => {
  it.each([
    ['english', 'en'],
    ['Hindi', 'hi'],
    [' MALAYALAM ', 'ml'],
    ['ar', 'ar'],
    ['Klingon', null],
    ['', null],
    [7, null],
  ])('%j → %j', (v, code) => {
    expect(languageCode(v)).toBe(code);
  });
});

describe('countWords', () => {
  it('counts words of any script, not marks', () => {
    expect(countWords('Yes — I need 2 accounts.')).toBe(5);
    expect(countWords('مرحبا كيف حالك؟')).toBe(3);
    expect(countWords(' … ')).toBe(0);
  });
});

describe('stored lines', () => {
  it('come back as they were, without what does not fit', () => {
    const line = { s: 1, a: 0, b: 2, t: 'Hello' };
    expect(
      readLines([line, null, { t: '' }, { t: 'x', s: 'a', a: -1 }])
    ).toEqual([line, { s: null, a: 0, b: 0, t: 'x' }]);
    expect(readLines('no')).toEqual([]);
  });

  it('read as a conversation', () => {
    expect(
      linesToText([
        { s: 1, a: 0, b: 1, t: 'Hello' },
        { s: null, a: 1, b: 2, t: 'Yes' },
      ])
    ).toBe('Speaker 1: Hello\nYes');
  });
});
