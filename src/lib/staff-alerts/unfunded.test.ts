import { describe, expect, it } from 'vitest';

import {
  UNFUNDED_DEFAULTS,
  unfundedDraft,
  unfundedSaveArgs,
  unfundedSettingsOk,
} from './unfunded';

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
    expect(Object.keys(unfundedSaveArgs(UNFUNDED_DEFAULTS))).toEqual([
      'p_staff_on',
      'p_customer_on',
      'p_send_time',
      'p_days',
      'p_staff_every_days',
      'p_customer_every_days',
      'p_customer_max',
      'p_template_name',
      'p_template_language',
    ]);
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
