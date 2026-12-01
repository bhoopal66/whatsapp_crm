import { describe, expect, it } from 'vitest';

import {
  HR_TEMPLATE_REFUSAL_CODE,
  isHrTemplate,
  isHrTemplateRefusal,
  mayUseHrTemplates,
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

  it('shows every template to HR staff and to admins', () => {
    expect(visibleToSender(rows, { role: 'agent', department: 'hr' })).toEqual(
      rows
    );
    expect(
      visibleToSender(rows, { role: 'admin', department: 'sales' })
    ).toEqual(rows);
  });
});

describe('refusesHrTemplate', () => {
  it('refuses only an HR template from someone outside HR', () => {
    const sales = { role: 'agent', department: 'sales' } as const;
    const hr = { role: 'agent', department: 'hr' } as const;
    expect(refusesHrTemplate('hr_offer', sales)).toBe(true);
    expect(refusesHrTemplate('welcome', sales)).toBe(false);
    expect(refusesHrTemplate('hr_offer', hr)).toBe(false);
    expect(refusesHrTemplate(undefined, sales)).toBe(false);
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
