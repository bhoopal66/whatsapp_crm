import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  caseChatUrl,
  TO_SUBMIT_PLACEHOLDERS,
  TO_SUBMIT_TEXT,
  TO_SUBMIT_TEXT_MAX,
  toSubmitLogText,
  toSubmitMessages,
  toSubmitSample,
  toSubmitTextProblem,
  type ToSubmitSummaryCase,
} from './to-submit-message';

const NOW = new Date('2026-12-16T06:00:00Z');
const ago = (hours: number) =>
  new Date(NOW.getTime() - hours * 3_600_000).toISOString();
const aCase = (
  over: Partial<ToSubmitSummaryCase> = {}
): ToSubmitSummaryCase => ({
  id: 'k-1',
  ref: 'SUB-26-00001',
  company: 'Solo',
  contact: null,
  bank: 'WIO',
  since: ago(90),
  open: 'group',
  ...over,
});
const CASES = [
  aCase({
    id: 'k-beta',
    ref: null,
    company: 'Beta LLC',
    bank: 'NBF',
    since: ago(30),
    open: 'case',
  }),
  aCase({
    company: 'Gamma  Trading\nFZE',
    since: ago(26),
    ref: 'SUB-26-00007',
  }),
  aCase({
    company: 'Alpha LLC',
    contact: 'Ahmed  Khan',
    since: ago(24 * 43 + 5),
    ref: 'SUB-26-00482',
    open: 'chat',
  }),
];
const messages = (over: Partial<Parameters<typeof toSubmitMessages>[0]> = {}) =>
  toSubmitMessages({
    accountId: '96ced23a-c59b-4324-a02b-6064342c3f4a',
    step: 'to_submit_coordinators',
    over: 24,
    fullName: 'Kabita Bista',
    cases: CASES,
    now: NOW,
    appUrl: 'https://crm.example',
    text: null,
    ...over,
  });
const text = (over: Parameters<typeof messages>[0] = {}) => {
  const parts = messages(over);
  expect(parts).toHaveLength(1);
  return parts[0].text;
};

describe('the summary', () => {
  it('names each case with its chat and a short link to it, by bank, longest waiting first', () => {
    expect(text()).toBe(
      [
        '*Cases waiting in To submit*',
        'Hi Kabita, still in To submit after more than 24 hours: 3 cases with your banks.',
        '',
        '*WIO* (2)',
        '• Alpha LLC: 43 days',
        'Chat with Ahmed Khan: https://crm.example/go/26-482-96ced2',
        '• Gamma Trading FZE: 1 day',
        'Group chat: https://crm.example/go/26-7-96ced2',
        '',
        '*NBF* (1)',
        '• Beta LLC: 1 day',
        'Case: https://crm.example/go/k-beta',
        '',
        'All cases: https://crm.example/cases',
      ].join('\n')
    );
  });

  it('reads right for one case, nobody’s name and an app without an address', () => {
    expect(
      text({
        step: 'to_submit_people',
        over: 1,
        fullName: null,
        cases: [aCase({ bank: '' })],
        appUrl: '',
      })
    ).toBe(
      [
        '*Cases waiting in To submit*',
        'Hi, still in To submit after more than 1 day: 1 case.',
        '',
        '*No bank* (1)',
        '• Solo: 3 days',
      ].join('\n')
    );
  });

  it('goes out in the workspace’s own words', () => {
    expect(
      text({
        cases: [aCase({ company: '{count} LLC' })],
        fullName: '{link} Bista',
        text: '  Dear {name}, {first_name}: {count} over {limit} {please}\n{cases}\nThanks, {count}  ',
      })
    ).toBe(
      [
        // One pass: what a value holds is not filled in again.
        'Dear {link} Bista, {link}: 1 case over 24 hours {please}',
        '*WIO* (1)',
        '• {count} LLC: 3 days',
        'Group chat: https://crm.example/go/26-1-96ced2',
        'Thanks, 1 case',
      ].join('\n')
    );
    expect(text({ text: ' \n ' })).toBe(text());
  });

  it('splits a long list into messages that each fit and together name every case once', () => {
    const many = Array.from({ length: 300 }, (_, i) =>
      aCase({
        id: `k-${i}`,
        ref: `SUB-26-${String(i + 1).padStart(5, '0')}`,
        company: `Company number ${i} with a long name`,
        contact: `Contact ${i}`,
        bank: i % 3 ? 'WIO' : 'NBF',
        since: ago(30 + i),
        open: 'chat',
      })
    );
    const parts = messages({ cases: many, text: 'A\n{cases}\nZ' });
    expect(parts.length).toBeGreaterThan(5);
    for (const p of parts) expect(p.text.length).toBeLessThan(4096);
    expect(parts[0].text).toMatch(/^A\n\*WIO\* \(200\)\n• /);
    expect(parts[1].text).toMatch(/^\(2\/\d+\)\n\*WIO\*\n• /);
    expect(parts.at(-1)!.text).toMatch(/\nZ$/);
    // Only the last one ends the message, only the first one begins it.
    expect(parts.filter((p) => /\nZ$/.test(p.text))).toHaveLength(1);
    const named = parts.flatMap((p) => p.cases);
    expect(new Set(named.map((c) => c.id)).size).toBe(300);
    expect(named).toHaveLength(300);
    for (const p of parts)
      for (const c of p.cases) expect(p.text).toContain(`• ${c.company}: `);
    expect(parts.reduce((n, p) => n + p.text.split('\n• ').length - 1, 0)).toBe(
      300
    );
  });

  it('fits beside the longest wording an admin may save', () => {
    const long = `${'x'.repeat(TO_SUBMIT_TEXT_MAX - 8)}\n{cases}`;
    expect(toSubmitTextProblem(long)).toBeNull();
    const parts = messages({
      text: long,
      cases: Array.from({ length: 60 }, (_, i) =>
        aCase({ id: `k-${i}`, company: `Company ${i} ${'y'.repeat(60)}` })
      ),
    });
    for (const p of parts) expect(p.text.length).toBeLessThan(4096);
    expect(parts.flatMap((p) => p.cases)).toHaveLength(60);
  });

  it('shows the settings page something for every placeholder', () => {
    const sample = toSubmitMessages({
      accountId: 'a1',
      step: 'to_submit_people',
      over: 3,
      fullName: 'Sara Ali',
      cases: toSubmitSample(NOW),
      now: NOW,
      appUrl: 'https://crm.example',
      text: TO_SUBMIT_PLACEHOLDERS.map((k) => `{${k}}`).join('\n'),
    });
    expect(sample).toHaveLength(1);
    expect(sample[0].text).not.toMatch(/[{}]/);
    expect(sample[0].text).toContain('Chat with Ahmed: ');
  });
});

describe('the link to a case’s chat', () => {
  it('is the number without its prefix and zeros and the workspace it counts in, else the id', () => {
    const url = (ref: string | null) =>
      caseChatUrl(
        'https://crm.example',
        '96CED23A-c59b-4324-a02b-6064342c3f4a',
        { id: 'the-id', ref }
      );
    expect(url('SUB-26-00482')).toBe('https://crm.example/go/26-482-96ced2');
    expect(url('NEW-26-100012')).toBe(
      'https://crm.example/go/26-100012-96ced2'
    );
    expect(url(null)).toBe('https://crm.example/go/the-id');
    expect(url('odd')).toBe('https://crm.example/go/the-id');
  });
});

describe('what an admin may save', () => {
  it('takes the built-in wording and a blank one', () => {
    for (const t of [...Object.values(TO_SUBMIT_TEXT), '', '  \n', '{cases}'])
      expect(toSubmitTextProblem(t)).toBeNull();
  });

  it('says what is wrong', () => {
    expect(toSubmitTextProblem('Hello')).toEqual({ problem: 'no_cases' });
    expect(toSubmitTextProblem('{Cases}')).toEqual({ problem: 'no_cases' });
    expect(toSubmitTextProblem('{cases} {bank}')).toEqual({
      problem: 'unknown',
      placeholder: 'bank',
    });
    expect(toSubmitTextProblem('{Name} {cases}')).toEqual({
      problem: 'unknown',
      placeholder: 'Name',
    });
    expect(
      toSubmitTextProblem(`{cases}${'x'.repeat(TO_SUBMIT_TEXT_MAX)}`)
    ).toEqual({ problem: 'too_long' });
  });
});

describe('the log', () => {
  it('keeps no customer', () => {
    expect(toSubmitLogText(CASES, 'freeform 2')).toBe(
      'Summary of 3 cases: WIO 2, NBF 1. Sent from freeform 2.'
    );
    expect(toSubmitLogText(CASES.slice(0, 1), 'freeform 2', 2)).toBe(
      'Summary of 1 case: NBF 1. Sent from freeform 2. 2 more cases may not have arrived.'
    );
  });
});

describe('442, beside the app', () => {
  const sql = readFileSync(
    path.resolve(
      __dirname,
      '../../../supabase/migrations/442_to_submit_chats.sql'
    ),
    'utf8'
  );

  it('has the same limit and the same required placeholder', () => {
    expect(sql).toContain(
      `char_length(%2$I) BETWEEN 1 AND ${TO_SUBMIT_TEXT_MAX} AND strpos(%2$I, ''{cases}'') > 0`
    );
    expect(sql).toContain(`char_length(v_text) > ${TO_SUBMIT_TEXT_MAX}`);
  });

  it('gives each case what the message shows', () => {
    const { id, company, bank, since, ...links } = aCase();
    void [id, company, bank, since];
    const fn = /FUNCTION private\.to_submit_case_links[\s\S]*?\$\$;/.exec(
      sql
    )![0];
    for (const key of Object.keys(links)) expect(fn).toContain(`'${key}', `);
    for (const open of ['group', 'chat', 'case'])
      expect(fn).toMatch(new RegExp(`(THEN|ELSE) '${open}'`));
  });
});
