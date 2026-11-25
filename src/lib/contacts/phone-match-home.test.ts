import { describe, expect, it } from 'vitest';

import { trimUrl } from '@/lib/chat/format';
import { phonesMatch } from './phone-match';

describe('a number stored without its country code', () => {
  it.each([
    ['050 523 4567', '+971 50 523 4567'],
    ['50 523 4567', '971505234567'],
    ['04 123 4567', '97141234567'],
    ['0971505234567', '971505234567'],
    ['98765 43210', '919876543210'],
  ])('%s is %s', (stored, sender) => {
    expect(phonesMatch(stored, sender)).toBe(true);
    expect(phonesMatch(sender, stored)).toBe(true);
  });

  // The same last eight digits, somewhere else: a stranger.
  it.each([
    ['050 523 4567', '12105234567'],
    ['050 523 4567', '966505234567'],
    ['0505234567', '447105234567'],
    ['50 523 4567', '13505234567'],
    ['04 123 4567', '14041234567'],
    ['98765 43210', '15876543210'],
    ['050 523 4567', '971565234567'],
  ])('%s is not %s', (stored, sender) => {
    expect(phonesMatch(stored, sender)).toBe(false);
    expect(phonesMatch(sender, stored)).toBe(false);
  });
});

describe('a link in team chat', () => {
  it('gives its trailing punctuation back', () => {
    expect(trimUrl('https://a.b/c).')).toBe('https://a.b/c');
    expect(trimUrl('https://a.b/c_(d)')).toBe('https://a.b/c_(d)');
    expect(trimUrl('https://a.b/c_(d)).')).toBe('https://a.b/c_(d)');
    expect(trimUrl('https://a.b/(c))')).toBe('https://a.b/(c)');
  });
  it('in one pass, however long', () => {
    const t0 = performance.now();
    trimUrl('https://a.b/' + ')'.repeat(200_000));
    trimUrl('https://a.b/' + '(' + ')'.repeat(200_000) + '.'.repeat(100_000));
    expect(performance.now() - t0).toBeLessThan(500);
  });
});
