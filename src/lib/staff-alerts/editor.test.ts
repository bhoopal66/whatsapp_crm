import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  chooseTemplate,
  draftForSave,
  filterOptions,
  hasErrors,
  resizeTemplateParams,
  seedMessage,
  setTemplateParam,
  serverFieldError,
  switchKind,
  templateVariableKeys,
  toggleId,
  validateDraft,
  type EditorTemplate,
} from './editor';
import {
  STAFF_ALERT_KINDS,
  STAFF_ALERT_PLACEHOLDERS,
  type StaffAlertKind,
  type StaffAlertRuleInput,
} from './types';
import { newDraft, type CompanyNumberOption } from './view';

const DEFAULTS: Record<StaffAlertKind, string> = {
  calls: 'calls default {first_name}',
  messages: 'messages default {count}',
  crm: 'crm default {time}',
};
const defaultMessage = (k: StaffAlertKind) => DEFAULTS[k];

const whapi: CompanyNumberOption = {
  id: 'w1',
  label: 'Sales',
  provider: 'whapi',
  connected: true,
  usesTemplate: false,
};
const meta: CompanyNumberOption = {
  id: 'm1',
  label: 'Meta',
  provider: 'meta',
  connected: true,
  usesTemplate: true,
};
const NUMBERS = [whapi, meta];

const utility: EditorTemplate = {
  id: 't1',
  status: 'APPROVED',
  category: 'UTILITY',
  body_text: 'Hi {{1}}, it is {{2}}.',
};
const marketing: EditorTemplate = {
  ...utility,
  id: 't2',
  category: 'MARKETING',
};
const TEMPLATES = [utility, marketing];

function draft(over: Partial<StaffAlertRuleInput> = {}): StaffAlertRuleInput {
  return {
    ...newDraft('No calls by 10:30', DEFAULTS.calls),
    channel_id: 'w1',
    ...over,
  };
}

describe('validateDraft', () => {
  it('accepts the defaults with a name, a number and a message', () => {
    expect(validateDraft(draft(), NUMBERS, TEMPLATES)).toEqual({});
  });

  it('needs a name, within 80 characters', () => {
    expect(validateDraft(draft({ name: '  ' }), NUMBERS, []).name).toBe(
      'nameRequired'
    );
    expect(
      validateDraft(draft({ name: 'x'.repeat(81) }), NUMBERS, []).name
    ).toBe('nameTooLong');
  });

  it('counts only from before the check time', () => {
    const at = (count_from: string, check_time: string) =>
      validateDraft(draft({ count_from, check_time }), NUMBERS, []).window;
    expect(at('00:00', '10:30')).toBeUndefined();
    expect(at('10:29', '10:30')).toBeUndefined();
    expect(at('10:30', '10:30')).toBe('windowOrder');
    expect(at('11:00', '10:30')).toBe('windowOrder');
    // Not a string comparison: 9:00 is before 10:30.
    expect(at('9:00', '10:30')).toBeUndefined();
    expect(at('', '10:30')).toBe('windowOrder');
  });

  it('needs a day and a role', () => {
    const e = validateDraft(draft({ days: [], roles: [] }), NUMBERS, []);
    expect(e.days).toBe('daysRequired');
    expect(e.roles).toBe('rolesRequired');
  });

  it('needs a calls rule to count outgoing, internal or incoming calls', () => {
    const none = {
      count_outgoing: false,
      count_internal: false,
      count_incoming: false,
    };
    expect(
      validateDraft(draft({ ...none, count_unanswered: true }), NUMBERS, [])
        .counts
    ).toBe('countsRequired');
    expect(
      validateDraft(draft({ ...none, count_incoming: true }), NUMBERS, [])
        .counts
    ).toBeUndefined();
    // Other kinds don't use the call boxes.
    expect(
      validateDraft(draft({ ...none, kind: 'messages' }), NUMBERS, []).counts
    ).toBeUndefined();
  });

  it('keeps the minimum within 1 to 500, except for CRM', () => {
    const min = (min_count: number, kind: StaffAlertKind = 'calls') =>
      validateDraft(draft({ min_count, kind }), NUMBERS, []).minCount;
    expect(min(1)).toBeUndefined();
    expect(min(500)).toBeUndefined();
    expect(min(0)).toBe('minCountRange');
    expect(min(501)).toBe('minCountRange');
    expect(min(Number.NaN)).toBe('minCountRange');
    expect(min(2.5)).toBe('minCountRange');
    expect(min(0, 'crm')).toBeUndefined();
  });

  it('needs a company number of the list', () => {
    expect(
      validateDraft(draft({ channel_id: null }), NUMBERS, []).channel
    ).toBe('channelRequired');
    expect(
      validateDraft(draft({ channel_id: 'gone' }), NUMBERS, []).channel
    ).toBe('channelRequired');
  });

  it('checks only the message on a linked-device number', () => {
    expect(
      validateDraft(draft({ message_text: ' ' }), NUMBERS, []).message
    ).toBe('messageRequired');
    expect(
      validateDraft(draft({ message_text: 'x'.repeat(1001) }), NUMBERS, [])
        .message
    ).toBe('messageTooLong');
    // A leftover template choice is not checked.
    expect(
      validateDraft(draft({ template_id: 'zzz' }), NUMBERS, TEMPLATES)
    ).toEqual({});
  });

  it('checks only the template on a Meta number', () => {
    const onMeta = (over: Partial<StaffAlertRuleInput>) =>
      validateDraft(
        draft({ channel_id: 'm1', message_text: '', ...over }),
        NUMBERS,
        TEMPLATES
      );
    expect(onMeta({}).template).toBe('templateRequired');
    expect(onMeta({}).message).toBeUndefined();
    expect(onMeta({ template_id: 't2' }).template).toBe('templateRequired');
    // An approved Utility template whose link button needs its own value
    // is refused by Meta on every send.
    const withButton: EditorTemplate = {
      ...utility,
      id: 't3',
      buttons: [{ type: 'URL', text: 'Open', url: 'https://x.test/{{1}}' }],
    };
    expect(
      validateDraft(
        draft({ channel_id: 'm1', message_text: '', template_id: 't3' }),
        NUMBERS,
        [...TEMPLATES, withButton]
      ).template
    ).toBe('templateRequired');
    expect(
      onMeta({ template_id: 't1', template_params: ['first_name'] })
        .templateParams
    ).toBe('templateParamsIncomplete');
    expect(
      onMeta({ template_id: 't1', template_params: ['first_name', 'time'] })
    ).toEqual({});
  });

  it('refuses a template with more than 10 variables', () => {
    const big: EditorTemplate = {
      ...utility,
      id: 'big',
      body_text: Array.from({ length: 11 }, (_, i) => `{{${i + 1}}}`).join(' '),
    };
    expect(
      validateDraft(draft({ channel_id: 'm1', template_id: 'big' }), NUMBERS, [
        big,
      ]).template
    ).toBe('templateTooManyVariables');
  });

  it('hasErrors', () => {
    expect(hasErrors({})).toBe(false);
    expect(hasErrors({ name: 'nameRequired' })).toBe(true);
  });
});

describe('switchKind', () => {
  it("replaces the old kind's untouched default", () => {
    const next = switchKind(draft(), 'messages', defaultMessage);
    expect(next.kind).toBe('messages');
    expect(next.message_text).toBe(DEFAULTS.messages);
  });

  it('keeps a text the admin wrote', () => {
    const edited = draft({ message_text: DEFAULTS.calls + '!' });
    expect(switchKind(edited, 'crm', defaultMessage).message_text).toBe(
      DEFAULTS.calls + '!'
    );
    // Another kind's default is not this kind's: kept too.
    const other = draft({ message_text: DEFAULTS.crm });
    expect(switchKind(other, 'messages', defaultMessage).message_text).toBe(
      DEFAULTS.crm
    );
  });

  it("fixes a CRM rule's minimum at 1 and keeps the others'", () => {
    expect(
      switchKind(draft({ min_count: 5 }), 'crm', defaultMessage).min_count
    ).toBe(1);
    expect(
      switchKind(draft({ min_count: 5 }), 'messages', defaultMessage).min_count
    ).toBe(5);
  });

  it('is a no-op for the same kind', () => {
    const d = draft();
    expect(switchKind(d, 'calls', defaultMessage)).toBe(d);
  });
});

describe('seedMessage', () => {
  it('fills an empty text on a linked-device number or none', () => {
    expect(
      seedMessage(draft({ message_text: '' }), NUMBERS, defaultMessage)
        .message_text
    ).toBe(DEFAULTS.calls);
    expect(
      seedMessage(
        draft({ message_text: '', channel_id: null, kind: 'crm' }),
        NUMBERS,
        defaultMessage
      ).message_text
    ).toBe(DEFAULTS.crm);
  });

  it('leaves a Meta rule and a written text alone', () => {
    expect(
      seedMessage(
        draft({ message_text: '', channel_id: 'm1' }),
        NUMBERS,
        defaultMessage
      ).message_text
    ).toBe('');
    expect(
      seedMessage(draft({ message_text: 'mine' }), NUMBERS, defaultMessage)
        .message_text
    ).toBe('mine');
  });
});

describe('template params', () => {
  it('pads with the first unused values and cuts to the count', () => {
    expect(resizeTemplateParams([], 3)).toEqual([
      'first_name',
      'time',
      'count',
    ]);
    expect(resizeTemplateParams(['time'], 2)).toEqual(['time', 'first_name']);
    expect(resizeTemplateParams(['date', 'rule', 'name'], 1)).toEqual(['date']);
    expect(resizeTemplateParams(['date'], 0)).toEqual([]);
  });

  it('never goes past 10 and drops unknown values', () => {
    expect(resizeTemplateParams([], 12)).toHaveLength(10);
    expect(resizeTemplateParams(['bogus' as never, 'count'], 2)).toEqual([
      'count',
      'first_name',
    ]);
  });

  it('sets one variable, sizing the list first', () => {
    expect(setTemplateParam([], 2, 'date', 3)).toEqual([
      'first_name',
      'time',
      'date',
    ]);
    expect(setTemplateParam(['count'], 5, 'date', 1)).toEqual(['count']);
  });

  it('choosing a template sizes the mapping to its body', () => {
    const next = chooseTemplate(
      draft({ template_params: ['rule', 'date', 'name'] }),
      utility
    );
    expect(next.template_id).toBe('t1');
    expect(next.template_params).toEqual(['rule', 'date']);
  });
});

describe('filterOptions', () => {
  const people = [
    { id: '1', label: 'Aïsha Khan' },
    { id: '2', label: 'Omar Farouk' },
    { id: '3', label: 'Khalid Omar' },
  ];

  it('keeps everything for an empty query', () => {
    expect(filterOptions(people, '  ')).toHaveLength(3);
  });

  it('matches every word, ignoring case and accents', () => {
    expect(filterOptions(people, 'aisha').map((p) => p.id)).toEqual(['1']);
    expect(filterOptions(people, 'OMAR').map((p) => p.id)).toEqual(['2', '3']);
    expect(filterOptions(people, 'omar kha').map((p) => p.id)).toEqual(['3']);
    expect(filterOptions(people, 'zed')).toEqual([]);
  });
});

describe('toggleId', () => {
  it('adds and removes, stopping at the limit', () => {
    expect(toggleId(['a'], 'b')).toEqual(['a', 'b']);
    expect(toggleId(['a', 'b'], 'a')).toEqual(['b']);
    expect(toggleId(['a', 'b'], 'c', 2)).toEqual(['a', 'b']);
    expect(toggleId(['a', 'b'], 'b', 2)).toEqual(['a']);
  });
});

describe('draftForSave', () => {
  it('trims the name and fixes the CRM minimum', () => {
    const out = draftForSave(
      draft({ name: '  X ', kind: 'crm', min_count: 4 }),
      NUMBERS
    );
    expect(out.name).toBe('X');
    expect(out.min_count).toBe(1);
  });

  it('drops the template of a rule moved to a linked-device number', () => {
    const out = draftForSave(
      draft({
        channel_id: 'w1',
        template_id: 't1',
        template_params: ['first_name', 'time'],
      }),
      NUMBERS
    );
    expect(out.template_id).toBeNull();
    expect(out.template_params).toEqual([]);
  });

  it('keeps the template on a Meta number', () => {
    const out = draftForSave(
      draft({
        channel_id: 'm1',
        template_id: 't1',
        template_params: ['first_name', 'time'],
      }),
      NUMBERS
    );
    expect(out.template_id).toBe('t1');
    expect(out.template_params).toEqual(['first_name', 'time']);
  });
});

describe('templateVariableKeys', () => {
  it('lists positional then named keys once each, in mapping order', () => {
    expect(templateVariableKeys('Hi {{1}} {{2}} {{1}}')).toEqual(['1', '2']);
    expect(
      templateVariableKeys('Hi {{customer_name}}, due {{due_date}}')
    ).toEqual(['customer_name', 'due_date']);
    expect(templateVariableKeys('')).toEqual([]);
  });
});

describe('serverFieldError', () => {
  it('maps the API field to an editor field and message key', () => {
    expect(serverFieldError('template_id')).toEqual({
      field: 'template',
      key: 'templateRequired',
    });
    expect(serverFieldError('check_time')?.field).toBe('window');
    expect(serverFieldError('body')).toBeNull();
    expect(serverFieldError(undefined)).toBeNull();
  });
});

describe('default messages in the catalogue', () => {
  const en = JSON.parse(
    readFileSync(join(process.cwd(), 'messages', 'en.json'), 'utf8')
  );
  const msgs = en.StaffAlertsEditor?.defaultMessages ?? {};

  it.each(STAFF_ALERT_KINDS)('%s has a default using known values', (k) => {
    const text: unknown = msgs[k];
    expect(typeof text).toBe('string');
    const keys = [...String(text).matchAll(/\{([a-z_]+)\}/g)].map((m) => m[1]);
    expect(keys.length).toBeGreaterThan(0);
    for (const key of keys)
      expect(STAFF_ALERT_PLACEHOLDERS as readonly string[]).toContain(key);
  });
});
