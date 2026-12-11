import { describe, expect, it } from 'vitest';

import {
  checkSendConfig,
  parseStaffAlertRuleInput,
  type StaffAlertTemplateCheck,
} from './validate';
import type { StaffAlertRuleInput } from './types';

const CH = '11111111-1111-4111-8111-111111111111';
const T1 = '22222222-2222-4222-8222-222222222222';
const U1 = '33333333-3333-4333-8333-333333333333';

const base = {
  name: 'No calls by 10:30',
  channel_id: CH,
  message_text: 'Hi {first_name}',
};

function refused(body: Record<string, unknown>) {
  const r = parseStaffAlertRuleInput({ ...base, ...body });
  if (r.ok) throw new Error('expected a refusal');
  return r.field;
}

function value(body: Record<string, unknown>): StaffAlertRuleInput {
  const r = parseStaffAlertRuleInput({ ...base, ...body });
  if (!r.ok) throw new Error(`${r.field}: ${r.error}`);
  return r.value;
}

describe('parseStaffAlertRuleInput', () => {
  it('fills defaults, trims and ignores unknown keys', () => {
    const v = value({ name: '  Morning  ', message_text: '  Hi  ', extra: 1 });
    expect(v.name).toBe('Morning');
    expect(v.message_text).toBe('Hi');
    expect(v.check_time).toBe('10:30');
    expect(v.days).toEqual([1, 2, 3, 4, 5, 6]);
    expect(v.enabled).toBe(false);
    expect(v.template_id).toBeNull();
    expect('extra' in v).toBe(false);
  });

  it('refuses a body that is not an object', () => {
    expect(parseStaffAlertRuleInput(null)).toMatchObject({
      ok: false,
      field: 'body',
    });
    expect(parseStaffAlertRuleInput([])).toMatchObject({
      ok: false,
      field: 'body',
    });
  });

  it('checks the name length', () => {
    expect(refused({ name: '   ' })).toBe('name');
    expect(refused({ name: 'x'.repeat(81) })).toBe('name');
    expect(refused({ name: 5 })).toBe('name');
  });

  it('checks the kind', () => {
    expect(refused({ kind: 'emails' })).toBe('kind');
  });

  it('accepts HH:MM:SS and returns HH:MM; refuses other shapes', () => {
    expect(
      value({ check_time: '11:15:00', count_from: '08:00:59' })
    ).toMatchObject({
      check_time: '11:15',
      count_from: '08:00',
    });
    expect(refused({ check_time: '24:00' })).toBe('check_time');
    expect(refused({ count_from: '8:00' })).toBe('count_from');
  });

  it('needs count_from before check_time', () => {
    expect(refused({ check_time: '09:00', count_from: '09:00' })).toBe(
      'count_from'
    );
  });

  it('checks days', () => {
    expect(value({ days: [5, 1, 3] }).days).toEqual([1, 3, 5]);
    expect(refused({ days: [] })).toBe('days');
    expect(refused({ days: [1, 1] })).toBe('days');
    expect(refused({ days: [0] })).toBe('days');
    expect(refused({ days: [1.5] })).toBe('days');
    expect(refused({ days: '1' })).toBe('days');
  });

  it('checks min_count, and forces 1 for crm', () => {
    expect(value({ min_count: 500 }).min_count).toBe(500);
    expect(refused({ min_count: 0 })).toBe('min_count');
    expect(refused({ min_count: 501 })).toBe('min_count');
    expect(refused({ min_count: 2.5 })).toBe('min_count');
    expect(value({ kind: 'crm', min_count: 40 }).min_count).toBe(1);
  });

  it('needs real booleans', () => {
    expect(refused({ enabled: 'true' })).toBe('enabled');
    expect(refused({ only_if_seen_today: 1 })).toBe('only_if_seen_today');
  });

  it('a calls rule counts outgoing, internal or incoming calls', () => {
    const none = {
      count_outgoing: false,
      count_internal: false,
      count_incoming: false,
    };
    expect(refused(none)).toBe('count_outgoing');
    expect(value({ ...none, kind: 'messages' }).kind).toBe('messages');
  });

  it('checks roles', () => {
    expect(refused({ roles: [] })).toBe('roles');
    expect(refused({ roles: ['agent', 'agent'] })).toBe('roles');
    expect(refused({ roles: ['bank_guest'] })).toBe('roles');
  });

  it('checks departments', () => {
    expect(value({ departments: ['hr'] }).departments).toEqual(['hr']);
    expect(refused({ departments: ['hr', 'hr'] })).toBe('departments');
    expect(refused({ departments: ['legal'] })).toBe('departments');
  });

  it('checks id lists', () => {
    expect(value({ user_ids: [U1] }).user_ids).toEqual([U1]);
    expect(refused({ team_ids: ['x'] })).toBe('team_ids');
    expect(refused({ user_ids: [U1, U1.toUpperCase()] })).toBe('user_ids');
    const many = Array.from(
      { length: 201 },
      (_, i) => `33333333-3333-4333-8333-${String(i).padStart(12, '0')}`
    );
    expect(refused({ exclude_user_ids: many })).toBe('exclude_user_ids');
  });

  it('needs a channel id', () => {
    expect(refused({ channel_id: null })).toBe('channel_id');
    expect(refused({ channel_id: 'abc' })).toBe('channel_id');
  });

  it('checks the message text', () => {
    expect(refused({ message_text: 3 })).toBe('message_text');
    expect(refused({ message_text: 'x'.repeat(1001) })).toBe('message_text');
    expect(
      value({ message_text: ` ${'x'.repeat(1000)} ` }).message_text
    ).toHaveLength(1000);
  });

  it('checks the template id and params', () => {
    expect(value({ template_id: T1 }).template_id).toBe(T1);
    expect(refused({ template_id: 'nope' })).toBe('template_id');
    expect(
      value({ template_params: ['name', 'count'] }).template_params
    ).toEqual(['name', 'count']);
    expect(refused({ template_params: ['phone'] })).toBe('template_params');
    expect(refused({ template_params: Array(11).fill('name') })).toBe(
      'template_params'
    );
  });
});

describe('checkSendConfig', () => {
  const ACC = 'acc-1';
  const input = value({});
  const meta = { accountId: ACC, provider: 'meta' as const, isPersonal: false };
  const whapi = {
    accountId: ACC,
    provider: 'whapi' as const,
    isPersonal: false,
  };
  const tpl = {
    account_id: ACC,
    status: 'APPROVED' as const,
    category: 'Utility' as const,
    body_text: 'Hi {{1}}, {{2}} calls',
  };

  it('needs a company number of the account', () => {
    expect(
      checkSendConfig(input, { channel: null, template: null, accountId: ACC })
    ).toMatchObject({ field: 'channel_id' });
    expect(
      checkSendConfig(input, {
        channel: { ...whapi, accountId: 'other' },
        template: null,
        accountId: ACC,
      })
    ).toMatchObject({ field: 'channel_id' });
    expect(
      checkSendConfig(input, {
        channel: { ...whapi, isPersonal: true },
        template: null,
        accountId: ACC,
      })
    ).toMatchObject({ field: 'channel_id' });
  });

  it('Meta: an approved utility template of the account, one param per variable', () => {
    const two = {
      ...input,
      message_text: '',
      template_params: [
        'name',
        'count',
      ] as StaffAlertRuleInput['template_params'],
    };
    expect(
      checkSendConfig(two, { channel: meta, template: tpl, accountId: ACC })
    ).toEqual({ ok: true });
    expect(
      checkSendConfig(two, {
        channel: meta,
        template: {
          ...tpl,
          status: 'approved' as never,
          category: 'UTILITY' as never,
        },
        accountId: ACC,
      })
    ).toEqual({ ok: true });
    expect(
      checkSendConfig(two, { channel: meta, template: null, accountId: ACC })
    ).toMatchObject({ field: 'template_id' });
    expect(
      checkSendConfig(two, {
        channel: meta,
        template: { ...tpl, account_id: 'other' },
        accountId: ACC,
      })
    ).toMatchObject({ field: 'template_id' });
    expect(
      checkSendConfig(two, {
        channel: meta,
        template: { ...tpl, status: 'PENDING' },
        accountId: ACC,
      })
    ).toMatchObject({ field: 'template_id' });
    expect(
      checkSendConfig(two, {
        channel: meta,
        template: { ...tpl, category: 'Marketing' },
        accountId: ACC,
      })
    ).toMatchObject({ field: 'template_id' });
    expect(
      checkSendConfig(
        { ...two, template_params: ['name'] },
        { channel: meta, template: tpl, accountId: ACC }
      )
    ).toMatchObject({ field: 'template_params' });
  });

  it('Meta: refuses a template Meta would refuse on every send, naming why', () => {
    const one = {
      ...input,
      message_text: '',
      template_params: ['name'] as StaffAlertRuleInput['template_params'],
    };
    const oneVar = { ...tpl, body_text: 'Hi {{1}}' };
    const check = (template: StaffAlertTemplateCheck) =>
      checkSendConfig(one, { channel: meta, template, accountId: ACC });
    expect(check(oneVar)).toEqual({ ok: true });
    expect(
      check({ ...oneVar, header_type: 'text', header_content: 'For {{1}}' })
    ).toMatchObject({
      field: 'template_id',
      error: expect.stringMatching(/header needs a value/),
    });
    expect(
      check({ ...oneVar, header_type: 'image', header_media_url: undefined })
    ).toMatchObject({
      field: 'template_id',
      error: expect.stringMatching(/header needs a value/),
    });
    expect(
      check({
        ...oneVar,
        buttons: [{ type: 'URL', text: 'Open', url: 'https://x.test/{{1}}' }],
      } as StaffAlertTemplateCheck)
    ).toMatchObject({
      field: 'template_id',
      error: expect.stringMatching(/link button/),
    });
    expect(
      check({
        ...oneVar,
        header_type: 'image',
        header_media_url: 'https://x.test/a.png',
        buttons: [{ type: 'URL', text: 'Open', url: 'https://x.test/' }],
      } as StaffAlertTemplateCheck)
    ).toEqual({ ok: true });
  });

  it('linked device: a text and no template', () => {
    expect(
      checkSendConfig(input, { channel: whapi, template: null, accountId: ACC })
    ).toEqual({ ok: true });
    expect(
      checkSendConfig(
        { ...input, message_text: ' ' },
        { channel: whapi, template: null, accountId: ACC }
      )
    ).toMatchObject({ field: 'message_text' });
    expect(
      checkSendConfig(
        { ...input, template_id: T1 },
        {
          channel: { ...whapi, provider: 'openwa' },
          template: null,
          accountId: ACC,
        }
      )
    ).toMatchObject({ field: 'template_id' });
  });
});
