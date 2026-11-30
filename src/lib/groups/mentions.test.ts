import { describe, expect, it } from 'vitest';

import {
  insertGroupMention,
  matchMentionMembers,
  mentionSegments,
  MENTIONS_MAX,
  normalizeMentions,
  serializeGroupMentions,
  uniqueMentionLabel,
} from './mentions';

describe('normalizeMentions', () => {
  it('keeps a number the text mentions', () => {
    expect(
      normalizeMentions('@971501234567 please check', ['971501234567'])
    ).toEqual(['971501234567']);
  });

  it('strips a leading plus', () => {
    expect(normalizeMentions('hi @971501234567', ['+971501234567'])).toEqual([
      '971501234567',
    ]);
  });

  it('returns [] for junk input', () => {
    for (const raw of [undefined, null, 'x', 5, {}, [1, null, {}], ['abc']]) {
      expect(normalizeMentions('@971501234567', raw)).toEqual([]);
    }
  });

  it('drops numbers of the wrong length', () => {
    expect(
      normalizeMentions('@1234567 @1234567890123456', [
        '1234567',
        '1234567890123456',
      ])
    ).toEqual([]);
  });

  it('drops a number the text does not contain as @digits', () => {
    expect(normalizeMentions('call 971501234567', ['971501234567'])).toEqual(
      []
    );
  });

  it('drops a number that is only the prefix of a longer @number', () => {
    expect(normalizeMentions('@9715012345678', ['971501234567'])).toEqual([]);
  });

  it('dedupes', () => {
    expect(
      normalizeMentions('@971501234567', ['971501234567', '+971501234567'])
    ).toEqual(['971501234567']);
  });

  it('caps the list', () => {
    const nums = Array.from({ length: 60 }, (_, i) => `9715000000${10 + i}`);
    const text = nums.map((n) => `@${n}`).join(' ');
    expect(normalizeMentions(text, nums)).toHaveLength(MENTIONS_MAX);
  });
});

const ALI = { waId: '971500000001', name: 'Ali Khan' };
const SARA = { waId: '971500000002', name: 'Sara' };
const BARE = { waId: '447700900123', name: null };

describe('matchMentionMembers', () => {
  it('matches by name or number, everyone for an empty query', () => {
    expect(matchMentionMembers([ALI, SARA, BARE], '')).toHaveLength(3);
    expect(matchMentionMembers([ALI, SARA, BARE], 'sa')).toEqual([SARA]);
    expect(matchMentionMembers([ALI, SARA, BARE], '+4477')).toEqual([BARE]);
    expect(matchMentionMembers([ALI, SARA, BARE], 'zz')).toEqual([]);
  });
  it('caps the list', () => {
    const many = Array.from({ length: 20 }, (_, i) => ({
      waId: `9715000000${String(i).padStart(2, '0')}`,
      name: `P${i}`,
    }));
    expect(matchMentionMembers(many, '', 8)).toHaveLength(8);
  });
});

describe('insertGroupMention', () => {
  it('replaces the @query with the label and a space', () => {
    expect(insertGroupMention('hi @sa', 3, 6, 'Sara')).toEqual({
      text: 'hi @Sara ',
      caret: 9,
    });
  });
});

describe('serializeGroupMentions', () => {
  it('sends each picked label as its number, in order of appearance', () => {
    expect(
      serializeGroupMentions('@Sara and @Ali Khan, please check', [
        { label: 'Ali Khan', waId: ALI.waId },
        { label: 'Sara', waId: SARA.waId },
      ])
    ).toEqual({
      text: `@${SARA.waId} and @${ALI.waId}, please check`,
      mentions: [SARA.waId, ALI.waId],
    });
  });
  it('prefers the longer label', () => {
    expect(
      serializeGroupMentions('@Ali Khan hi', [
        { label: 'Ali', waId: '971500000009' },
        { label: 'Ali Khan', waId: ALI.waId },
      ])
    ).toEqual({ text: `@${ALI.waId} hi`, mentions: [ALI.waId] });
  });
  it('leaves an edited-away label as plain text', () => {
    expect(
      serializeGroupMentions('@Saraa hi', [{ label: 'Sara', waId: SARA.waId }])
    ).toEqual({ text: '@Saraa hi', mentions: [] });
  });
  it('handles labels with regex characters', () => {
    expect(
      serializeGroupMentions('@+447700900123 ok', [
        { label: '+447700900123', waId: BARE.waId },
      ])
    ).toEqual({ text: `@${BARE.waId} ok`, mentions: [BARE.waId] });
  });
});

describe('mentionSegments', () => {
  it('labels known numbers and keeps the rest as text', () => {
    const names = new Map([[SARA.waId, 'Sara']]);
    expect(
      mentionSegments(`hi @${SARA.waId} and @${BARE.waId}!`, (w) =>
        names.get(w)
      )
    ).toEqual([
      { type: 'text', text: 'hi ' },
      { type: 'mention', waId: SARA.waId, label: 'Sara' },
      { type: 'text', text: ' and ' },
      { type: 'mention', waId: BARE.waId, label: `+${BARE.waId}` },
      { type: 'text', text: '!' },
    ]);
  });
  it('leaves short numbers and plain text alone', () => {
    expect(mentionSegments('call @123 now', () => null)).toEqual([
      { type: 'text', text: 'call @123 now' },
    ]);
  });
});

describe('two people with the same name', () => {
  const A = { waId: '971500000001', label: 'Ali' };
  const B = { waId: '971500004567', label: 'Ali' };

  it('the second gets the last four digits of their number', () => {
    expect(uniqueMentionLabel('Ali', A.waId, [])).toBe('Ali');
    expect(uniqueMentionLabel('Ali', B.waId, [A])).toBe('Ali 4567');
    // Picking the same person again keeps their label.
    expect(uniqueMentionLabel('Ali', A.waId, [A])).toBe('Ali');
  });

  it('each is sent as their own number', () => {
    const picked = [A, { waId: B.waId, label: 'Ali 4567' }];
    expect(serializeGroupMentions('hi @Ali and @Ali 4567', picked)).toEqual({
      text: `hi @${A.waId} and @${B.waId}`,
      mentions: [A.waId, B.waId],
    });
  });
});

describe('label endings', () => {
  it('ends a label at any punctuation, Arabic too', () => {
    const picked = [{ waId: '971500000001', label: 'Ali' }];
    for (const tail of ['، مرحبا', '؟', '-ok', ' hi', '']) {
      expect(serializeGroupMentions(`@Ali${tail}`, picked).mentions).toEqual([
        '971500000001',
      ]);
    }
    expect(serializeGroupMentions('@Alia hi', picked).mentions).toEqual([]);
  });
});
