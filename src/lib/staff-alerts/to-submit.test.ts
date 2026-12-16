import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  byBank,
  TO_SUBMIT_DEFAULTS,
  TO_SUBMIT_MAX,
  toSubmitDraft,
  toSubmitSaveArgs,
  toSubmitSettingsOk,
  waited,
} from './to-submit';
import { NOTHING_SENT } from './to-submit-run';

const NOW = new Date('2026-12-16T06:00:00Z');
const ago = (hours: number) =>
  new Date(NOW.getTime() - hours * 3_600_000).toISOString();
const dir = path.resolve(__dirname, '../../../supabase/migrations');
const migration = (number: string) =>
  readFileSync(
    path.join(
      dir,
      readdirSync(dir).find((f) => f.startsWith(number + '_'))!
    ),
    'utf8'
  );
const sql = migration('438');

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

  it('puts a case whose time is not known before the others', () => {
    const list = [ago(50), null, ago(99)].map((since) => ({
      bank: 'A',
      since,
    }));
    expect(byBank(list)[0].cases.map((c) => c.since)).toEqual([
      null,
      ago(99),
      ago(50),
    ]);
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
    // 442 restates the claim: both say the same.
    for (const file of [sql, migration('442')]) {
      const codes = /'\{(no_number,[a-z_,]+)\}'/.exec(file)![1].split(',');
      expect(codes).toEqual(['no_number', ...NOTHING_SENT]);
    }
  });
});
