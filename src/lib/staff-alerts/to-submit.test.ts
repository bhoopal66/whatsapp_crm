import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  byBank,
  TO_SUBMIT_DEFAULTS,
  TO_SUBMIT_MAX,
  toSubmitDraft,
  toSubmitLogText,
  toSubmitSaveArgs,
  toSubmitSettingsOk,
  toSubmitText,
  waited,
  type ToSubmitCase,
} from './to-submit';
import { NOTHING_SENT } from './to-submit-run';

const NOW = new Date('2026-12-16T06:00:00Z');
const ago = (hours: number) =>
  new Date(NOW.getTime() - hours * 3_600_000).toISOString();
const CASES: ToSubmitCase[] = [
  { company: 'Beta LLC', bank: 'NBF', since: ago(30) },
  { company: 'Gamma  Trading\nFZE', bank: 'WIO', since: ago(26) },
  { company: 'Alpha LLC', bank: 'WIO', since: ago(24 * 43 + 5) },
];
const dir = path.resolve(__dirname, '../../../supabase/migrations');
const sql = readFileSync(
  path.join(
    dir,
    readdirSync(dir).find((f) => f.startsWith('438_'))!
  ),
  'utf8'
);

describe('the summary', () => {
  const text = (over: Partial<Parameters<typeof toSubmitText>[0]> = {}) =>
    toSubmitText({
      step: 'to_submit_coordinators',
      over: 24,
      fullName: 'Kabita Bista',
      cases: CASES,
      now: NOW,
      appUrl: 'https://crm.example',
      ...over,
    });

  it('lists a coordinator their cases by bank, longest waiting first', () => {
    expect(text()).toBe(
      [
        '*Cases waiting in To submit*',
        'Hi Kabita, 3 cases with your banks have been in To submit for more than 24 hours.',
        '',
        '*WIO* (2)',
        '• Alpha LLC: 43 days',
        '• Gamma Trading FZE: 1 day',
        '',
        '*NBF* (1)',
        '• Beta LLC: 1 day',
        '',
        'Open them in the CRM: https://crm.example/cases',
      ].join('\n')
    );
  });

  it('counts in days for a chosen person, and reads right for one case', () => {
    const one = text({
      step: 'to_submit_people',
      over: 3,
      fullName: null,
      cases: [{ company: 'Solo', bank: '', since: ago(90) }],
      appUrl: '',
    });
    expect(one).toBe(
      [
        '*Cases waiting in To submit*',
        '1 case has been in To submit for more than 3 days.',
        '',
        '*No bank* (1)',
        '• Solo: 3 days',
      ].join('\n')
    );
  });

  it('says how many more there are when the list is too long', () => {
    const many = Array.from({ length: 400 }, (_, i) => ({
      company: `Company number ${i} with a long name`,
      bank: i % 2 ? 'WIO' : 'NBF',
      since: ago(30 + i),
    }));
    const long = text({ cases: many });
    const listed = long.split('\n').filter((l) => l.startsWith('•')).length;
    expect(long.length).toBeLessThan(4096);
    expect(listed).toBeGreaterThan(50);
    expect(long).toContain(`…and ${400 - listed} more.`);
  });

  it('leaves no customer in the log', () => {
    const log = toSubmitLogText(CASES, 'freeform 2');
    expect(log).toBe('Summary of 3 cases: WIO 2, NBF 1. Sent from freeform 2.');
  });
});

describe('cases by bank', () => {
  it('puts the fuller bank first, then the name', () => {
    const at = ago(1);
    const list = ['B', 'C', 'A', 'C'].map((bank) => ({
      company: bank,
      bank,
      since: at,
    }));
    expect(byBank(list).map((b) => b.bank)).toEqual(['C', 'A', 'B']);
  });

  it('counts whole hours on the first day, then whole days', () => {
    expect(waited(ago(0), NOW)).toEqual({ unit: 'hours', n: 0 });
    expect(waited(ago(23.9), NOW)).toEqual({ unit: 'hours', n: 23 });
    expect(waited(ago(47.9), NOW)).toEqual({ unit: 'days', n: 1 });
    expect(waited(ago(240), NOW)).toEqual({ unit: 'days', n: 10 });
  });
});

describe('the settings', () => {
  it('reads a saved row in one order, without the seconds', () => {
    const shuffled = Object.fromEntries(
      Object.entries(TO_SUBMIT_DEFAULTS).reverse()
    ) as unknown as typeof TO_SUBMIT_DEFAULTS;
    expect(
      JSON.stringify(toSubmitDraft({ ...shuffled, send_time: '10:00:00' }))
    ).toBe(JSON.stringify(TO_SUBMIT_DEFAULTS));
    expect(toSubmitDraft(null)).toEqual(TO_SUBMIT_DEFAULTS);
  });

  it('refuses what 438 would refuse', () => {
    expect(toSubmitSettingsOk(TO_SUBMIT_DEFAULTS)).toBe(true);
    for (const bad of [
      { days: [] },
      { coordinator_hours: Number.NaN },
      { coordinator_hours: TO_SUBMIT_MAX.hours + 1 },
      { people_days: 0 },
      { admin_days: 2.5 },
    ])
      expect(toSubmitSettingsOk({ ...TO_SUBMIT_DEFAULTS, ...bad })).toBe(false);
  });
});

describe('438, beside the app', () => {
  it('takes exactly the arguments the page sends', () => {
    const params =
      /FUNCTION public\.staff_alert_to_submit_save\(([\s\S]*?)\)\s*RETURNS/
        .exec(sql)![1]
        .match(/p_\w+/g);
    expect(Object.keys(toSubmitSaveArgs(TO_SUBMIT_DEFAULTS)).sort()).toEqual(
      params!.sort()
    );
  });

  it('starts from the same values and has the same limits', () => {
    const table = /staff_alert_to_submit \(([\s\S]*?)\n\);/.exec(sql)![1];
    for (const [key, value] of Object.entries(TO_SUBMIT_DEFAULTS)) {
      const shown = Array.isArray(value)
        ? `'{${value.join(',')}}'`
        : typeof value === 'string'
          ? `'${value}'`
          : String(value);
      const line = new RegExp(`^  ${key} .*DEFAULT (.+),$`, 'm').exec(table);
      expect([key, line?.[1]]).toEqual([key, shown]);
    }
    expect(table).toContain(
      `coordinator_hours BETWEEN 1 AND ${TO_SUBMIT_MAX.hours}`
    );
    expect(table).toContain(`admin_days BETWEEN 1 AND ${TO_SUBMIT_MAX.days}`);
  });

  it('hands out again only what certainly was not sent', () => {
    const codes = /'\{(no_number,[a-z_,]+)\}'/.exec(sql)![1].split(',');
    expect(codes).toEqual(['no_number', ...NOTHING_SENT]);
  });
});
