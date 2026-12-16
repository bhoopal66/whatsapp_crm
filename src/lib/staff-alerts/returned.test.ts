import { readFileSync } from 'node:fs';
import path from 'node:path';

import { createTranslator } from 'next-intl';
import { describe, expect, it } from 'vitest';

import ar from '../../../messages/ar.json';
import en from '../../../messages/en.json';
import ko from '../../../messages/ko.json';
import { RETURNED_TEXT_MAX, returnedTextProblem } from './returned';

const sql = readFileSync(
  path.resolve(
    __dirname,
    '../../../supabase/migrations/444_returned_cases_banner.sql'
  ),
  'utf8'
);

describe("an admin's own words", () => {
  it('may say how many, and nothing else in braces', () => {
    expect(returnedTextProblem('Act on {count} today')).toBeNull();
    expect(returnedTextProblem('Act today')).toBeNull();
    expect(returnedTextProblem(' ')).toBeNull();
    expect(returnedTextProblem('{count} of {Bank}')).toEqual({
      problem: 'unknown',
      placeholder: 'Bank',
    });
  });

  it('are as long as 444 allows', () => {
    const longest = 'x'.repeat(RETURNED_TEXT_MAX);
    expect(returnedTextProblem(`${longest}\n`)).toBeNull();
    expect(returnedTextProblem(`${longest}x`)).toEqual({
      problem: 'too_long',
    });
    expect(sql).toContain(`char_length(banner_text) <= ${RETURNED_TEXT_MAX}`);
  });
});

describe('the built-in words', () => {
  const t = (locale: string, messages: object) =>
    createTranslator({
      locale,
      messages: messages as typeof en,
      namespace: 'CaseBanner.returned',
    });

  it.each(Object.entries({ en, ar, ko }))(
    '%s: an admin edits them with {count} in place',
    (locale, messages) => {
      const words = t(locale, messages)('text', { count: '{count}' });
      expect(words.split('{count}')).toHaveLength(2);
    }
  );

  it('read right for one case and for many', () => {
    const say = t('en', en);
    expect(
      [1, 3].map((n) => say('text', { count: say('count', { n }) }))
    ).toEqual([
      'You have 1 case in Returned to RO, waiting for you to act.',
      'You have 3 cases in Returned to RO, waiting for you to act.',
    ]);
  });
});
