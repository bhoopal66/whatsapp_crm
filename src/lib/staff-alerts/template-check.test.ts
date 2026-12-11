import { describe, expect, it } from 'vitest';

import {
  isStaffAlertTemplateUsable,
  staffAlertTemplateProblem,
  type StaffAlertTemplateFields,
} from './template-check';

const base: StaffAlertTemplateFields = {
  status: 'APPROVED',
  category: 'Utility',
  body_text: 'Hi {{1}}, it is {{2}}.',
};

describe('staffAlertTemplateProblem', () => {
  it('accepts an approved Utility template whose values are all in the body', () => {
    expect(staffAlertTemplateProblem(base)).toBeNull();
    expect(isStaffAlertTemplateUsable(base)).toBe(true);
  });

  it('refuses a template that is not approved, or not Utility', () => {
    expect(staffAlertTemplateProblem({ ...base, status: 'PENDING' })).toBe(
      'not_approved_utility'
    );
    expect(staffAlertTemplateProblem({ ...base, category: 'Marketing' })).toBe(
      'not_approved_utility'
    );
  });

  it('refuses a text header with a variable, and keeps a fixed one', () => {
    expect(
      staffAlertTemplateProblem({
        ...base,
        header_type: 'text',
        header_content: 'Alert for {{1}}',
      })
    ).toBe('header_needs_value');
    expect(
      staffAlertTemplateProblem({
        ...base,
        header_type: 'text',
        header_content: 'Daily check',
      })
    ).toBeNull();
  });

  it('refuses a media header without a stored link, and keeps one with it', () => {
    expect(staffAlertTemplateProblem({ ...base, header_type: 'image' })).toBe(
      'header_needs_value'
    );
    expect(
      staffAlertTemplateProblem({
        ...base,
        header_type: 'document',
        header_media_url: 'https://example.invalid/guide.pdf',
      })
    ).toBeNull();
  });

  it('refuses a link button with a variable; other buttons need nothing', () => {
    expect(
      staffAlertTemplateProblem({
        ...base,
        buttons: [
          { type: 'URL', text: 'Open', url: 'https://example.invalid/{{1}}' },
        ],
      })
    ).toBe('button_needs_value');
    expect(
      staffAlertTemplateProblem({
        ...base,
        buttons: [
          { type: 'URL', text: 'Open', url: 'https://example.invalid/crm' },
          { type: 'QUICK_REPLY', text: 'OK' },
          { type: 'PHONE_NUMBER', text: 'Call', phone_number: '+9710000000' },
          { type: 'COPY_CODE', text: 'Copy', example: 'ABC' },
        ],
      })
    ).toBeNull();
  });

  it('refuses a body with more variables than a rule can fill', () => {
    const body = Array.from({ length: 11 }, (_, i) => `{{${i + 1}}}`).join(' ');
    expect(staffAlertTemplateProblem({ ...base, body_text: body })).toBe(
      'too_many_variables'
    );
  });
});
