import { describe, expect, it } from 'vitest';

import { contactsListPath, customerPath, isFromTeam } from './customer-links';

describe('customer-links', () => {
  it('recognises only from=team', () => {
    expect(isFromTeam('team')).toBe(true);
    expect(isFromTeam(undefined)).toBe(false);
    expect(isFromTeam('other')).toBe(false);
    expect(isFromTeam(['team', 'x'])).toBe(false);
  });
  it('returns to the list the customer was opened from', () => {
    expect(contactsListPath(true)).toBe('/team-contacts');
    expect(contactsListPath(false)).toBe('/contacts');
  });
  it('marks a customer link opened from the team list', () => {
    expect(customerPath('abc', true)).toBe('/contacts/abc?from=team');
    expect(customerPath('abc', false)).toBe('/contacts/abc');
  });
});

describe('customerPath encodes the id (code scanning #4, #5)', () => {
  it('cannot be turned into another address', () => {
    expect(customerPath('../settings', false)).toBe('/contacts/..%2Fsettings');
    expect(customerPath('x?y#z', true)).toBe('/contacts/x%3Fy%23z?from=team');
    const id = '6f1c2d3e-4a5b-4c6d-8e7f-0123456789ab';
    expect(customerPath(id, false)).toBe(`/contacts/${id}`);
  });
});
