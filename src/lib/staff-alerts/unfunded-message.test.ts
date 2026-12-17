import { describe, expect, it } from 'vitest';

import type { ToSubmitSummaryCase } from './to-submit-message';
import {
  isUnfundedTemplateUsable,
  UNFUNDED_CUSTOMER_TEXT,
  UNFUNDED_STAFF_TEXT,
  unfundedCustomerText,
  unfundedCustomerTextProblem,
  unfundedStaffMessages,
  unfundedStaffTextProblem,
  unfundedTemplateParams,
} from './unfunded-message';

const NOW = new Date('2026-12-17T06:00:00Z');
const one: ToSubmitSummaryCase = {
  id: '11111111-1111-4111-8111-111111111111',
  ref: 'SUB-26-00482',
  company: 'Sample Trading LLC',
  contact: 'Ahmed',
  bank: 'Mashreq',
  since: '2026-12-10T08:00:00Z',
  open: 'group',
};
const staff = (
  over: Partial<Parameters<typeof unfundedStaffMessages>[0]> = {}
) =>
  unfundedStaffMessages({
    accountId: '22222222-2222-4222-8222-222222222222',
    fullName: 'Sara Khan',
    cases: [one],
    now: NOW,
    appUrl: 'https://app.test',
    text: null,
    ...over,
  });

describe('the reminder to the person responsible', () => {
  it('names their cases, how long each has waited and its chat', () => {
    const [part, ...more] = staff();
    expect(more).toEqual([]);
    expect(part.cases).toEqual([one]);
    expect(part.text).toContain(
      'Hi Sara, approved by the bank but not funded yet: 1 case.'
    );
    expect(part.text).toContain('*Mashreq* (1)\n• Sample Trading LLC: 6 days');
    expect(part.text).toMatch(/Group chat: https:\/\/app\.test\/go\/26-482-/);
    expect(part.text).toMatch(/press "Stop reminders"\.$/);
  });

  it('says it in the words of the workspace', () => {
    const [part] = staff({ text: '{name}: {count}\n{cases}\n{link}' });
    expect(part.text).toMatch(/^Sara Khan: 1 case\n/);
    expect(part.text).toMatch(/https:\/\/app\.test\/cases\?stage=Approved$/);
  });

  it('refuses words without the list, unknown values and too long ones', () => {
    expect(unfundedStaffTextProblem('')).toBeNull();
    expect(unfundedStaffTextProblem(UNFUNDED_STAFF_TEXT)).toBeNull();
    expect(unfundedStaffTextProblem('Hi {first_name}')).toEqual({
      problem: 'no_cases',
    });
    expect(unfundedStaffTextProblem('{cases} {bank}')).toEqual({
      problem: 'unknown',
      placeholder: 'bank',
    });
    expect(unfundedStaffTextProblem('{cases}' + 'x'.repeat(2000))).toEqual({
      problem: 'too_long',
    });
  });
});

const facts = {
  contact_name: 'Ahmed Ali',
  company: 'Sample Trading LLC',
  bank: 'Mashreq',
  product: 'Bank Account',
};

describe('the message to the customer', () => {
  it('greets them by first name and names the bank and the product', () => {
    const text = unfundedCustomerText(facts, null);
    expect(text).toMatch(
      /^Hi Ahmed, your \*Mashreq\* bank account is approved/
    );
    expect(text).not.toMatch(/[{}]/);
  });

  it('has no name for a contact saved under the company or a number', () => {
    for (const contact_name of ['sample trading llc', '971501234567', null])
      expect(unfundedCustomerText({ ...facts, contact_name }, null)).toMatch(
        /^Hi there, /
      );
  });

  it('reads well without a bank or a product', () => {
    expect(
      unfundedCustomerText({ ...facts, bank: null, product: null }, null)
    ).toMatch(/^Hi Ahmed, your bank account is approved/);
  });

  it('keeps a value that looks like a placeholder as it is', () => {
    expect(
      unfundedCustomerText({ ...facts, company: '{bank}' }, '{company}')
    ).toBe('{bank}');
  });

  it('refuses unknown values and too long words, and needs no value', () => {
    expect(unfundedCustomerTextProblem(UNFUNDED_CUSTOMER_TEXT)).toBeNull();
    expect(unfundedCustomerTextProblem('Please fund it')).toBeNull();
    expect(unfundedCustomerTextProblem('{cases}')).toEqual({
      problem: 'unknown',
      placeholder: 'cases',
    });
    expect(unfundedCustomerTextProblem('x'.repeat(1001))).toEqual({
      problem: 'too_long',
    });
  });

  it('fills a Meta template of exactly two values', () => {
    expect(unfundedTemplateParams(facts)).toEqual([
      'Ahmed',
      'Mashreq bank account',
    ]);
    const t = { status: 'APPROVED', category: 'Utility' };
    const usable = (body_text: string, more = {}) =>
      isUnfundedTemplateUsable({ ...t, body_text, ...more });
    expect(usable('Hi {{1}}, your {{2}} is not funded yet.')).toBe(true);
    expect(usable('Hi {{1}}')).toBe(false);
    expect(usable('Hi {{1}} {{2}} {{3}}')).toBe(false);
    expect(usable('Hi {{1}} {{2}}', { category: 'Marketing' })).toBe(false);
    expect(usable('Hi {{1}} {{2}}', { status: 'PENDING' })).toBe(false);
  });
});
