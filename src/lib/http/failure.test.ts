import { createTranslator } from 'next-intl';
import { describe, expect, it } from 'vitest';

import ar from '../../../messages/ar.json';
import en from '../../../messages/en.json';
import ko from '../../../messages/ko.json';
import {
  answerWords,
  failureKey,
  failureWords,
  RequestError,
  type FailureT,
} from './failure';

const catalogues = { en, ar, ko };
const words = (failure: unknown, locale: keyof typeof catalogues = 'en') =>
  failureWords(
    createTranslator({
      locale,
      messages: catalogues[locale] as typeof en,
      namespace: 'Common.failure',
    }) as FailureT,
    failure,
    (phone) => `+${phone}`
  );

const NO_ANSWER = en.Common.failure.noAnswer;

describe('failureWords', () => {
  it("says the route's own words", () => {
    expect(words(new RequestError(502, { error: ' Not connected. ' }))).toBe(
      'Not connected.'
    );
  });

  it.each([
    ['a proxy page', 502, null],
    ['a timeout', 504, null],
    ['an empty reason', 500, { error: '' }],
    ['a reason that is no text', 500, { error: { code: 1 } }],
    ['no connection at all', 0, null],
  ])('never says a bare status: %s', (_name, status, body) => {
    expect(words(new RequestError(status, body))).toBe(NO_ANSWER);
  });

  it('says what to do where the status tells', () => {
    expect(failureKey(401)).toBe('signedOut');
    expect(failureKey(413)).toBe('tooBig');
    expect(failureKey(429)).toBe('tooMany');
  });

  it.each([
    ['a fetch that failed', new TypeError('Failed to fetch')],
    ['the same in Safari', new TypeError('Load failed')],
    [
      'a page where JSON was expected',
      new SyntaxError(
        'Unexpected token \'<\', "<!DOCTYPE "... is not valid JSON'
      ),
    ],
    ['a time limit', new DOMException('signal timed out', 'TimeoutError')],
    // supabase-js hands a failed fetch on as a message.
    ["supabase-js's own", { message: 'TypeError: Failed to fetch' }],
    ['an upload that found no network', new Error('Failed to fetch')],
  ])("never says the browser's error: %s", (_name, thrown) => {
    expect(words(thrown)).toBe(NO_ANSWER);
  });

  it('keeps what a screen worded itself', () => {
    expect(words(new Error('Pick a template first.'))).toBe(
      'Pick a template first.'
    );
  });

  it.each([
    ['a read the database refused', { code: '57014', message: 'timeout' }],
    ['nothing at all', undefined],
  ])('does not say nobody answered: %s', (_name, thrown) => {
    expect(words(thrown)).toBe(en.Common.failure.unknown);
  });

  it("says the screen's own line for what is no error", () => {
    const say = (failure: unknown) =>
      failureWords(((key) => key) as FailureT, failure, String, 'Not saved.');
    expect(say({ message: 'duplicate key value' })).toBe('Not saved.');
    expect(say(undefined)).toBe('Not saved.');
    expect(say(new TypeError('Failed to fetch'))).toBe('noAnswer');
  });

  it('names the number that is not on WhatsApp, in every language', () => {
    const failure = new RequestError(502, {
      error: 'The number you are writing to does not seem to be on WhatsApp.',
      not_on_whatsapp: '971500000001',
    });
    expect(words(failure)).toBe(
      '+971500000001 does not seem to be on WhatsApp. ' +
        'Check the number, or call the person.'
    );
    for (const locale of ['ar', 'ko'] as const) {
      expect(words(failure, locale)).toContain('+971500000001');
    }
  });
});

describe('answerWords', () => {
  it('is null for anything that is not a text of ours', () => {
    for (const body of [null, undefined, 'x', 5, {}, { error: 5 }]) {
      expect(answerWords(body)).toBeNull();
    }
  });
});
