import { describe, expect, it } from 'vitest';

import {
  STAFF_ALERT_DEFAULTS,
  type AutomationNumberInfo,
  type StaffAlertRule,
} from './types';
import {
  audienceCount,
  automationNumberName,
  automationNumberSending,
  automationNumberState,
  companyNumberOptions,
  daysSummary,
  duplicateInput,
  errorMessageKey,
  insertPlaceholder,
  newDraft,
  renderPreview,
  ruleToInput,
  ruleWarnings,
  sampleVars,
  splitError,
  templateVariableCount,
  toggleDay,
  toSubmitDescriptionKey,
  whoSummary,
} from './view';

const rule: StaffAlertRule = {
  ...newDraft('No calls', 'Hi {first_name}'),
  id: 'r1',
  account_id: 'a1',
  enabled: true,
  channel_id: 'c1',
  created_by: null,
  updated_by: null,
  created_at: '2026-12-11T00:00:00Z',
  updated_at: '2026-12-11T00:00:00Z',
};

describe('drafts', () => {
  it('a new draft starts from the defaults, off, with no number', () => {
    const d = newDraft('Rule', 'text');
    expect(d.enabled).toBe(false);
    expect(d.days).toEqual([1, 2, 3, 4, 5, 6]);
    expect(d.check_time).toBe('10:30');
    expect(d.channel_id).toBeNull();
    d.days.push(7);
    expect(STAFF_ALERT_DEFAULTS.days).toHaveLength(6);
  });

  it('rule → input drops the server fields', () => {
    const input = ruleToInput(rule);
    expect(input).not.toHaveProperty('id');
    expect(input).not.toHaveProperty('updated_at');
    expect(input.name).toBe('No calls');
  });

  it('a duplicate is named as a copy and starts off', () => {
    const copy = duplicateInput(rule, (n) => `${n} (copy)`);
    expect(copy.name).toBe('No calls (copy)');
    expect(copy.enabled).toBe(false);
    expect(copy.channel_id).toBe('c1');
  });
});

describe('daysSummary', () => {
  it('names every day, Mon–Fri and Mon–Sat', () => {
    expect(daysSummary([1, 2, 3, 4, 5, 6, 7])).toEqual({ key: 'everyDay' });
    expect(daysSummary([5, 4, 3, 2, 1])).toEqual({ key: 'weekdays' });
    expect(daysSummary([1, 2, 3, 4, 5, 6])).toEqual({ key: 'monToSat' });
  });
  it('lists anything else in order', () => {
    expect(daysSummary([7, 1, 3])).toEqual({ key: 'list', days: [1, 3, 7] });
  });
  it('toggles a day and keeps the list ascending', () => {
    expect(toggleDay([1, 3], 2)).toEqual([1, 2, 3]);
    expect(toggleDay([1, 2, 3], 2)).toEqual([1, 3]);
  });
});

describe('whoSummary', () => {
  it('every role and no filter is everyone', () => {
    expect(whoSummary(rule).everyone).toBe(true);
  });
  it('names the roles only when some are left out', () => {
    const s = whoSummary({ ...rule, roles: ['agent'], team_ids: ['t1'] });
    expect(s).toMatchObject({ everyone: false, roles: ['agent'], teams: 1 });
  });
});

describe('whoSummary conditions', () => {
  it('a calls rule that requires an extension says so', () => {
    expect(
      whoSummary({ ...rule, kind: 'calls', require_extension: true })
        .extensionOnly
    ).toBe(true);
    expect(
      whoSummary({ ...rule, kind: 'calls', require_extension: false })
        .extensionOnly
    ).toBe(false);
  });
  it('the extension check is a calls-rule thing only', () => {
    expect(
      whoSummary({ ...rule, kind: 'messages', require_extension: true })
        .extensionOnly
    ).toBe(false);
  });
  it('only_if_seen_today is reported, and everyone stays about filters', () => {
    const s = whoSummary({
      ...rule,
      kind: 'messages',
      require_extension: false,
      only_if_seen_today: true,
    });
    expect(s.seenTodayOnly).toBe(true);
    expect(s.everyone).toBe(true);
    expect(
      whoSummary({ ...rule, only_if_seen_today: false }).seenTodayOnly
    ).toBe(false);
  });
  it('only_if_seen_today is not reported on a CRM rule, which ignores it', () => {
    // A rule switched from calls to CRM keeps the flag; the check does not
    // apply it, so the card must not say so.
    expect(
      whoSummary({ ...rule, kind: 'crm', only_if_seen_today: true })
        .seenTodayOnly
    ).toBe(false);
  });
});

describe('insertPlaceholder', () => {
  it('inserts at the caret and moves it past the token', () => {
    expect(insertPlaceholder('Hi ,', 'name', 3)).toEqual({
      text: 'Hi {name},',
      caret: 9,
    });
  });
  it('replaces a selection and clamps an out-of-range caret', () => {
    expect(insertPlaceholder('Hi you', 'name', 3, 6).text).toBe('Hi {name}');
    expect(insertPlaceholder('ab', 'time', 99).text).toBe('ab{time}');
  });
});

describe('renderPreview', () => {
  const vars = sampleVars({
    fullName: 'Sara Ali',
    rule: { name: 'R', min_count: 2, check_time: '10:30', count_from: '00:00' },
    today: new Date(2026, 11, 11),
  });
  it('fills known keys in one pass and leaves unknown ones', () => {
    expect(
      renderPreview('{first_name} {count}/{minimum} {date} {x} {{1}}', vars)
    ).toBe('Sara 0/2 11/12/2026 {x} {{1}}');
  });
  it('does not re-expand a value that looks like a key', () => {
    const v = { ...vars, name: '{time}' };
    expect(renderPreview('{name}', v)).toBe('{time}');
  });
});

it('counts template variables', () => {
  expect(templateVariableCount('Hi {{1}}, {{2}} and {{1}}')).toBe(2);
  expect(templateVariableCount('')).toBe(0);
  expect(templateVariableCount(null)).toBe(0);
});

it('splits code: detail', () => {
  expect(splitError('gateway_refused: 470 window closed')).toEqual({
    code: 'gateway_refused',
    detail: '470 window closed',
  });
  expect(splitError('no_number')).toEqual({ code: 'no_number', detail: null });
  expect(splitError(null)).toEqual({ code: '', detail: null });
});

describe('company numbers and warnings', () => {
  const options = companyNumberOptions([
    {
      id: 'c1',
      provider: 'whapi',
      label: 'Sales',
      is_personal: false,
      status: 'connected',
    },
    {
      id: 'c2',
      provider: 'meta',
      label: null,
      is_personal: false,
      status: 'disconnected',
    },
    {
      id: 'p1',
      provider: 'openwa',
      label: 'Mine',
      is_personal: true,
      status: 'connected',
    },
  ]);
  it('labels an unnamed non-Meta number by its phone number', () => {
    const [a, b, c] = companyNumberOptions([
      {
        id: 'abcdef123456',
        provider: 'openwa',
        label: ' ',
        is_personal: false,
        status: 'connected',
        phone_number_id: '971501234567',
      },
      {
        id: 'ffffffff0000',
        provider: 'whapi',
        label: null,
        is_personal: false,
        status: 'connected',
      },
      {
        id: 'eeeeeeee1111',
        provider: 'meta',
        label: null,
        is_personal: false,
        status: 'connected',
        phone_number_id: '1098765',
      },
    ]);
    expect(a.label).toBe('971501234567');
    expect(b.label).toBe('ffffffff');
    expect(c.label).toBe('eeeeeeee');
  });
  it('offers company numbers only, marking Meta and disconnected ones', () => {
    expect(options.map((o) => o.id)).toEqual(['c1', 'c2']);
    expect(options[1]).toMatchObject({ usesTemplate: true, connected: false });
  });
  it('warns about a missing number, a dropped one, a template, a message', () => {
    expect(ruleWarnings({ ...rule, channel_id: 'gone' }, options, [])).toEqual([
      'no_channel',
    ]);
    expect(ruleWarnings({ ...rule, message_text: ' ' }, options, [])).toEqual([
      'no_message',
    ]);
    expect(
      ruleWarnings({ ...rule, channel_id: 'c2', template_id: 't1' }, options, [
        { id: 't1', status: 'PENDING', category: 'UTILITY' },
      ])
    ).toEqual(['channel_disconnected', 'template_missing']);
    expect(
      ruleWarnings({ ...rule, channel_id: 'c2', template_id: 't1' }, options, [
        { id: 't1', status: 'approved', category: 'Utility' },
      ])
    ).toEqual(['channel_disconnected']);
    // No phone is connected to stand in for it.
    expect(
      ruleWarnings(
        { ...rule, channel_id: 'c2', template_id: 't1' },
        options.filter((o) => o.id === 'c2'),
        [{ id: 't1', status: 'approved', category: 'Utility' }]
      )
    ).toEqual(['no_stand_in']);
    // Meta would refuse it on every send: its header needs a value.
    expect(
      ruleWarnings({ ...rule, channel_id: 'c2', template_id: 't1' }, options, [
        {
          id: 't1',
          status: 'APPROVED',
          category: 'UTILITY',
          header_type: 'text',
          header_content: 'Order {{1}}',
        },
      ])
    ).toEqual(['channel_disconnected', 'template_missing']);
  });
});

describe('the number for automatic messages', () => {
  const number: AutomationNumberInfo = {
    id: 'abcdefgh-1',
    label: 'Robot',
    phone: '971500000009',
    status: 'connected',
    linked: true,
    fallback: false,
    note: null,
  };
  const down: AutomationNumberInfo = { ...number, status: 'disconnected' };
  const options = companyNumberOptions([
    {
      id: 'c1',
      provider: 'whapi',
      label: 'Sales',
      is_personal: false,
      status: 'disconnected',
    },
  ]);

  it('is waiting for its scan until a phone has linked', () => {
    expect(automationNumberState(null)).toBe('none');
    expect(automationNumberState({ ...number, linked: false })).toBe(
      'unlinked'
    );
    expect(automationNumberState(number)).toBe('connected');
    expect(automationNumberState(down)).toBe('disconnected');
  });

  it('names the number the rules send from, once it is linked', () => {
    expect(automationNumberName(null)).toBeNull();
    expect(automationNumberName({ ...number, linked: false })).toBeNull();
    expect(automationNumberName(number)).toBe('Robot');
    expect(automationNumberName(down)).toBe('Robot');
    expect(automationNumberName({ ...number, label: ' ' })).toBe(
      '+971500000009'
    );
    expect(automationNumberName({ ...number, label: null, phone: null })).toBe(
      'abcdefgh'
    );
  });

  it('is named as the sender only while it sends', () => {
    const others = { ...down, fallback: true };
    expect(automationNumberSending(number)).toBe('Robot');
    // Nothing goes out meanwhile, and the rule's warning says so.
    expect(automationNumberSending(down)).toBe('Robot');
    expect(automationNumberSending(others)).toBeNull();
    expect(
      [null, { ...number, linked: false }, number, down, others].map(
        toSubmitDescriptionKey
      )
    ).toEqual([
      'description',
      'description',
      'descriptionFrom',
      'descriptionWaits',
      'descriptionOthers',
    ]);
  });

  it("drops the warnings of the rule's own number once it is linked", () => {
    const gone = { ...rule, channel_id: null };
    expect(ruleWarnings(rule, options, [], number)).toEqual([]);
    expect(ruleWarnings(gone, options, [], number)).toEqual([]);
    const waiting = { ...number, linked: false };
    expect(ruleWarnings(rule, options, [], waiting)).toEqual(['no_stand_in']);
    expect(ruleWarnings(gone, options, [], waiting)).toEqual(['no_channel']);
  });

  it('warns an enabled rule while it is down and nothing stands in', () => {
    expect(ruleWarnings(rule, options, [], down)).toEqual([
      'automation_disconnected',
    ]);
    expect(
      ruleWarnings({ ...rule, enabled: false }, options, [], down)
    ).toEqual([]);
    expect(
      ruleWarnings(rule, options, [], { ...down, fallback: true })
    ).toEqual([]);
  });

  it('still warns about a missing text or template', () => {
    const empty = { ...rule, channel_id: null, message_text: ' ' };
    expect(ruleWarnings(empty, options, [], number)).toEqual(['no_message']);
    expect(
      ruleWarnings({ ...empty, template_id: 't1' }, options, [], number)
    ).toEqual(['template_missing']);
  });
});

describe('audienceCount', () => {
  const members = [
    {
      user_id: 'u1',
      role: 'agent',
      deactivated_at: null,
      whatsapp_number: '971500000001',
    },
    {
      user_id: 'u2',
      role: 'agent',
      deactivated_at: null,
      whatsapp_number: null,
    },
    {
      user_id: 'u3',
      role: 'admin',
      deactivated_at: null,
      whatsapp_number: '971500000003',
      department: 'hr' as const,
    },
    {
      user_id: 'u4',
      role: 'agent',
      deactivated_at: '2026-01-01',
      whatsapp_number: '971500000004',
    },
  ];
  const teams = new Map([['t1', ['u1']]]);
  it('counts active people with a number the filters match', () => {
    expect(audienceCount(rule, members, teams)).toBe(2);
    expect(audienceCount({ ...rule, roles: ['agent'] }, members, teams)).toBe(
      1
    );
    expect(audienceCount({ ...rule, team_ids: ['t1'] }, members, teams)).toBe(
      1
    );
    expect(
      audienceCount({ ...rule, departments: ['hr'] }, members, teams)
    ).toBe(1);
    expect(audienceCount({ ...rule, user_ids: ['u3'] }, members, teams)).toBe(
      1
    );
    expect(
      audienceCount({ ...rule, exclude_user_ids: ['u1'] }, members, teams)
    ).toBe(1);
  });
});

describe('errorMessageKey', () => {
  it('keeps a known code and its detail', () => {
    expect(errorMessageKey('gateway_refused: 131026 not on WhatsApp')).toEqual({
      key: 'gateway_refused',
      detail: '131026 not on WhatsApp',
    });
    expect(errorMessageKey('no_own_number')).toEqual({
      key: 'no_own_number',
      detail: null,
    });
  });
  it('turns anything else into unknown with the whole text', () => {
    expect(errorMessageKey('Invalid member id')).toEqual({
      key: 'unknown',
      detail: 'Invalid member id',
    });
    expect(errorMessageKey(null)).toEqual({ key: 'unknown', detail: null });
  });
});
