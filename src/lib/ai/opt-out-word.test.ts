import { describe, expect, it } from 'vitest';
import { OPT_OUT_WORDS, optOutWordOf } from './opt-out-word';
import { isOptOutText } from '@/lib/deal-rooms/webhook';

describe('optOutWordOf', () => {
  it('finds a turn that is only an opt-out word, as written', () => {
    expect(optOutWordOf('STOP')).toBe('STOP');
    expect(optOutWordOf('stop')).toBe('stop');
    expect(optOutWordOf('Unsubscribe')).toBe('Unsubscribe');
    expect(optOutWordOf('إيقاف')).toBe('إيقاف');
    expect(optOutWordOf('الغاء')).toBe('الغاء');
  });

  it('ignores spaces and punctuation around the word', () => {
    expect(optOutWordOf('  Stop.  ')).toBe('Stop');
    expect(optOutWordOf('STOP!!')).toBe('STOP');
    expect(optOutWordOf('"stop"')).toBe('stop');
    expect(optOutWordOf('🚫 STOP')).toBe('STOP');
  });

  it('folds hamza seats, harakat and the tatweel', () => {
    // إلغاء written without the hamza, with a tatweel, with a haraka.
    expect(optOutWordOf('الغاء')).not.toBeNull();
    expect(optOutWordOf('إلغـاء')).not.toBeNull();
    expect(optOutWordOf('إِلغاء')).not.toBeNull();
    expect(optOutWordOf('ايقاف')).not.toBeNull();
  });

  it('reads through invisible format characters and a Persian yeh', () => {
    // A zero-width space, a zero-width non-joiner, direction marks.
    expect(optOutWordOf('st\u200Bop')).toBe('stop');
    expect(optOutWordOf('إل\u200Cغاء')).toBe('إلغاء');
    expect(optOutWordOf('\u200FSTOP\u200E')).toBe('STOP');
    // ایقاف as an Urdu or Persian keyboard types it (U+06CC).
    expect(optOutWordOf('ا\u06CCقاف')).not.toBeNull();
  });

  it('finds the word on a line of its own in a burst', () => {
    expect(optOutWordOf('ok\nSTOP')).toBe('STOP');
    expect(optOutWordOf('STOP\r\nthanks')).toBe('STOP');
    expect(optOutWordOf('ok\rSTOP')).toBe('STOP');
    expect(optOutWordOf('ok\u2028STOP')).toBe('STOP');
  });

  it('leaves a word inside a sentence to a reader', () => {
    expect(optOutWordOf('stop sending the form twice')).toBeNull();
    expect(optOutWordOf('please stop')).toBeNull();
    expect(
      optOutWordOf('Can I unsubscribe from the newsletter only?')
    ).toBeNull();
    expect(optOutWordOf('non-stop')).toBeNull();
    expect(optOutWordOf('stopped')).toBeNull();
    expect(optOutWordOf('إلغاء الطلب')).toBeNull();
  });

  it('finds nothing in an empty or wordless turn', () => {
    expect(optOutWordOf('')).toBeNull();
    expect(optOutWordOf('   \n  ')).toBeNull();
    expect(optOutWordOf('👍')).toBeNull();
    expect(optOutWordOf('...')).toBeNull();
  });

  it('is one list with deal-room groups: each word is an opt-out in both', () => {
    expect(OPT_OUT_WORDS.length).toBeGreaterThan(0);
    for (const word of OPT_OUT_WORDS) {
      expect(isOptOutText(word)).toBe(true);
      expect(isOptOutText(word.toUpperCase())).toBe(true);
      expect(optOutWordOf(word)).toBe(word);
    }
  });
});
