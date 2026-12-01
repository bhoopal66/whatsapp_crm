import { describe, expect, it } from 'vitest';

import {
  HR_TEMPLATE_REFUSAL_CODE,
  hrTemplateRefusalMessage,
  isHrTemplate,
  isHrTemplateRefusal,
  mayUseHrTemplates,
  mayUseTemplate,
  refusesHrTemplate,
  visibleToSender,
} from './hr-templates';

describe('isHrTemplate', () => {
  it('is a name starting with hr_, in any case, after trimming', () => {
    expect(isHrTemplate('hr_interview_invite')).toBe(true);
    expect(isHrTemplate('HR_Offer')).toBe(true);
    expect(isHrTemplate('  hr_x ')).toBe(true);
    expect(isHrTemplate('hr_')).toBe(true);
  });

  it('is not any other name, nor a non-string', () => {
    expect(isHrTemplate('welcome')).toBe(false);
    expect(isHrTemplate('hr')).toBe(false);
    expect(isHrTemplate('hrx_offer')).toBe(false);
    expect(isHrTemplate('sales_hr_follow_up')).toBe(false);
    expect(isHrTemplate('')).toBe(false);
    expect(isHrTemplate(null)).toBe(false);
    expect(isHrTemplate(undefined)).toBe(false);
    expect(isHrTemplate(42)).toBe(false);
  });
});

describe('mayUseHrTemplates', () => {
  it('lets HR staff of any staff role use them', () => {
    for (const role of ['agent', 'team_leader', 'viewer'] as const) {
      expect(mayUseHrTemplates({ role, department: 'hr' })).toBe(true);
    }
  });

  it('lets owners and admins use them whatever their department', () => {
    expect(mayUseHrTemplates({ role: 'owner', department: 'sales' })).toBe(
      true
    );
    expect(mayUseHrTemplates({ role: 'admin', department: 'it' })).toBe(true);
  });

  it('keeps them from everyone else', () => {
    expect(mayUseHrTemplates({ role: 'agent', department: 'sales' })).toBe(
      false
    );
    expect(
      mayUseHrTemplates({ role: 'team_leader', department: 'accounts' })
    ).toBe(false);
    expect(mayUseHrTemplates({ role: 'bank_guest', department: 'hr' })).toBe(
      false
    );
  });

  it('fails closed while the profile is unknown', () => {
    expect(mayUseHrTemplates({ role: null, department: 'hr' })).toBe(false);
    expect(mayUseHrTemplates({ role: undefined, department: undefined })).toBe(
      false
    );
  });
});

describe('visibleToSender', () => {
  const rows = [
    { name: 'welcome' },
    { name: 'hr_offer' },
    { name: 'HR_Interview' },
    { name: 'follow_up' },
  ];

  it('hides HR templates from a sales agent, keeping the order', () => {
    expect(
      visibleToSender(rows, { role: 'agent', department: 'sales' }).map(
        (r) => r.name
      )
    ).toEqual(['welcome', 'follow_up']);
  });

  it('shows HR staff only the hr_ templates, keeping the order', () => {
    expect(
      visibleToSender(rows, { role: 'agent', department: 'hr' }).map(
        (r) => r.name
      )
    ).toEqual(['hr_offer', 'HR_Interview']);
    expect(
      visibleToSender(rows, { role: 'team_leader', department: 'hr' }).map(
        (r) => r.name
      )
    ).toEqual(['hr_offer', 'HR_Interview']);
  });

  it('shows every template to owners and admins, whatever their department', () => {
    expect(
      visibleToSender(rows, { role: 'admin', department: 'sales' })
    ).toEqual(rows);
    expect(visibleToSender(rows, { role: 'owner', department: 'hr' })).toEqual(
      rows
    );
  });

  it('shows nothing while the profile is unknown', () => {
    expect(visibleToSender(rows, { role: null, department: null })).toEqual([]);
  });
});

describe('mayUseTemplate', () => {
  it('keeps a bank guest away from hr_ templates, whatever the department', () => {
    const guest = { role: 'bank_guest', department: 'hr' } as const;
    expect(mayUseTemplate('hr_offer', guest)).toBe(false);
    expect(mayUseTemplate('welcome', guest)).toBe(true);
  });
});

describe('refusesHrTemplate', () => {
  it('refuses an hr_ template from outside HR and any other template from HR staff', () => {
    const sales = { role: 'agent', department: 'sales' } as const;
    const hr = { role: 'agent', department: 'hr' } as const;
    const admin = { role: 'admin', department: 'hr' } as const;
    expect(refusesHrTemplate('hr_offer', sales)).toBe(true);
    expect(refusesHrTemplate('welcome', sales)).toBe(false);
    expect(refusesHrTemplate('hr_offer', hr)).toBe(false);
    expect(refusesHrTemplate('welcome', hr)).toBe(true);
    expect(refusesHrTemplate('welcome', admin)).toBe(false);
    expect(refusesHrTemplate('hr_offer', admin)).toBe(false);
  });

  it('never refuses a send that names no template', () => {
    const hr = { role: 'agent', department: 'hr' } as const;
    expect(refusesHrTemplate(undefined, hr)).toBe(false);
    expect(refusesHrTemplate('  ', hr)).toBe(false);
  });

  it('words the refusal for the case', () => {
    expect(hrTemplateRefusalMessage('hr_offer')).toBe(
      'This template is for the HR team only.'
    );
    expect(hrTemplateRefusalMessage('welcome')).toBe(
      'HR staff can send only HR templates.'
    );
  });
});

describe('isHrTemplateRefusal', () => {
  it('reads the routes 403 by its code', () => {
    expect(isHrTemplateRefusal(403, { code: HR_TEMPLATE_REFUSAL_CODE })).toBe(
      true
    );
    expect(isHrTemplateRefusal(403, { code: 'forbidden' })).toBe(false);
    expect(isHrTemplateRefusal(409, { code: HR_TEMPLATE_REFUSAL_CODE })).toBe(
      false
    );
    expect(isHrTemplateRefusal(403, null)).toBe(false);
  });
});
