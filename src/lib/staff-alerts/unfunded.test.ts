import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  UNFUNDED_BLOCKED,
  UNFUNDED_DEFAULTS,
  UNFUNDED_LIMITS,
  unfundedChanges,
  unfundedDraft,
  unfundedSaveArgs,
  unfundedSettingsOk,
} from './unfunded';
import {
  UNFUNDED_CUSTOMER_TEXT_MAX,
  UNFUNDED_STAFF_TEXT_MAX,
} from './unfunded-message';

const sql = readFileSync(
  path.resolve(
    __dirname,
    '../../../supabase/migrations/451_unfunded_reminders.sql'
  ),
  'utf8'
);

describe('what is written here and in 451', () => {
  it('has the same defaults', () => {
    const table = sql
      .slice(sql.indexOf('EXISTS public.staff_alert_unfunded ('))
      .split('\n');
    for (const [key, value] of Object.entries(UNFUNDED_DEFAULTS)) {
      const column = table.find((line) => line.trim().startsWith(`${key} `));
      if (value === null) expect(column).toMatch(/ NULL,$/);
      else
        expect(column).toContain(
          ` DEFAULT ${
            Array.isArray(value)
              ? `'{${value.join()}}'`
              : typeof value === 'string'
                ? `'${value}'`
                : value
          }`
        );
    }
  });

  it('has the same limits', () => {
    for (const [key, { min, max }] of Object.entries(UNFUNDED_LIMITS))
      expect(sql).toContain(`${key} BETWEEN ${min} AND ${max}`);
    expect(sql).toContain(
      `char_length(staff_text) <= ${UNFUNDED_STAFF_TEXT_MAX} `
    );
    expect(sql).toContain(
      `char_length(customer_text) <= ${UNFUNDED_CUSTOMER_TEXT_MAX} `
    );
  });

  it('has the same reasons for no message, in the same order', () => {
    const reasons = /CASE (WHEN s\.stopped_at[\s\S]*?) END/.exec(sql)![1];
    expect([
      ...[...reasons.matchAll(/THEN '(\w+)'/g)].map((m) => m[1]),
      'max_reached',
    ]).toEqual(UNFUNDED_BLOCKED);
    expect(sql).toContain("THEN 'max_reached'");
  });
});

describe('the settings of the funding reminders', () => {
  it('start with both automations off', () => {
    const draft = unfundedDraft(null);
    expect(draft).toMatchObject({ staff_on: false, customer_on: false });
    expect(draft.staff_every_days).toBe(2);
    expect(draft.customer_every_days).toBe(7);
  });

  it('read what is saved, without its texts and the seconds', () => {
    const saved = {
      ...UNFUNDED_DEFAULTS,
      staff_on: true,
      send_time: '09:30:00',
      staff_text: 'Own',
      customer_text: null,
    };
    expect(unfundedDraft(saved)).toEqual({
      ...UNFUNDED_DEFAULTS,
      staff_on: true,
      send_time: '09:30',
    });
  });

  it('save under the names the database has', () => {
    const params = /staff_alert_unfunded_save\(([\s\S]*?)\)\n/.exec(sql)![1];
    expect(Object.keys(unfundedSaveArgs(UNFUNDED_DEFAULTS))).toEqual(
      [...params.matchAll(/(p_\w+) /g)].map((m) => m[1])
    );
  });

  it('save only what changed; no template is said, not left out', () => {
    expect(unfundedSaveArgs({ customer_on: false })).toEqual({
      p_customer_on: false,
    });
    expect(
      unfundedSaveArgs({ template_name: null, template_language: null })
    ).toEqual({ p_template_name: '', p_template_language: '' });
  });

  it('drop an edit that is back at the saved value', () => {
    const saved = UNFUNDED_DEFAULTS;
    expect(
      unfundedChanges(saved, {
        customer_every_days: 7,
        days: [...saved.days],
        customer_max: Number.NaN,
      })
    ).toEqual({ customer_max: Number.NaN });
  });

  it.each([
    [{ template_name: 'a', template_language: 'ar' }],
    [{ template_name: 'b', template_language: 'en' }],
    [{ template_name: null, template_language: null }],
  ])('keep a template whole: %o', (edits) => {
    const saved = {
      ...UNFUNDED_DEFAULTS,
      template_name: 'a',
      template_language: 'en',
    };
    expect(unfundedChanges(saved, edits)).toEqual(edits);
    expect(unfundedChanges({ ...saved, ...edits }, edits)).toEqual({});
  });

  it.each([
    [{ days: [] }],
    [{ staff_every_days: 0 }],
    [{ staff_every_days: 31 }],
    [{ staff_every_days: 1.5 }],
    [{ staff_every_days: Number.NaN }],
    [{ customer_every_days: 2 }],
    [{ customer_every_days: 61 }],
    [{ customer_max: 0 }],
    [{ customer_max: 53 }],
  ])('refuse %o', (change) => {
    expect(unfundedSettingsOk(UNFUNDED_DEFAULTS)).toBe(true);
    expect(unfundedSettingsOk({ ...UNFUNDED_DEFAULTS, ...change })).toBe(false);
  });
});
