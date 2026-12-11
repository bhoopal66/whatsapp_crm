import { describe, expect, it } from 'vitest';

import {
  renderStaffAlertText,
  staffAlertVars,
  templateBodyParams,
} from './render';

const vars = staffAlertVars({
  fullName: '  Sara Al Mansoori ',
  observed: 0,
  rule: {
    name: 'Morning calls',
    min_count: 3,
    check_time: '10:30:00',
    count_from: '08:00:00',
  },
  localDate: '2026-12-11',
});

describe('staffAlertVars', () => {
  it('derives every placeholder', () => {
    expect(vars).toEqual({
      name: 'Sara Al Mansoori',
      first_name: 'Sara',
      count: '0',
      minimum: '3',
      time: '10:30',
      since: '08:00',
      date: '11/12/2026',
      rule: 'Morning calls',
    });
  });
});

describe('renderStaffAlertText', () => {
  it('fills known keys and leaves unknown ones', () => {
    expect(
      renderStaffAlertText(
        'Hi {first_name}: {count}/{minimum} since {since} on {date} {unknown}',
        vars
      )
    ).toBe('Hi Sara: 0/3 since 08:00 on 11/12/2026 {unknown}');
  });

  it('never substitutes a value a second time', () => {
    const v = { ...vars, name: 'Sara {rule}' };
    expect(renderStaffAlertText('{name} / {rule}', v)).toBe(
      'Sara {rule} / Morning calls'
    );
  });
});

describe('templateBodyParams', () => {
  it('maps placeholders in order', () => {
    expect(
      templateBodyParams(['first_name', 'time', 'first_name'], vars)
    ).toEqual(['Sara', '10:30', 'Sara']);
  });

  it('sends a blank value as "-": Meta refuses a blank parameter', () => {
    const nameless = staffAlertVars({
      fullName: '  ',
      observed: 0,
      rule: {
        name: 'Calls',
        min_count: 1,
        check_time: '10:30',
        count_from: '00:00',
      },
      localDate: '2026-12-11',
    });
    expect(
      templateBodyParams(['name', 'first_name', 'count'], nameless)
    ).toEqual(['-', '-', '0']);
  });
});
