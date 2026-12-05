import { describe, expect, it } from 'vitest';

import { customerAccess } from './customer-access';
import {
  dealRows,
  dealsFromRead,
  headerActions,
  overflowItems,
} from './customer-layout';

describe('headerActions', () => {
  it('gives a viewer only the WhatsApp chat link', () => {
    const a = headerActions(customerAccess('viewer'));
    expect(a).toEqual({ bar: ['whatsapp'], secondary: [], menu: [] });
    expect(overflowItems(a, true)).toEqual([]);
  });

  it('gives an agent call, send and edit but no delete', () => {
    const a = headerActions(customerAccess('agent'));
    expect(a.bar).toEqual(['call', 'whatsapp', 'message']);
    expect(a.secondary).toEqual(['template', 'edit']);
    expect(a.menu).toEqual([]);
  });

  it('keeps delete in the menu for an admin, and moves secondary ones there on a phone', () => {
    const a = headerActions(customerAccess('admin'));
    expect(overflowItems(a, false)).toEqual(['delete']);
    expect(overflowItems(a, true)).toEqual(['template', 'edit', 'delete']);
  });

  it('offers Clear opt-out in the menu, before delete, to an admin or owner of an opted-out customer', () => {
    for (const role of ['admin', 'owner'] as const) {
      const a = headerActions(customerAccess(role), { optedOut: true });
      expect(a.menu).toEqual(['clearOptOut', 'delete']);
      expect(a.bar).not.toContain('clearOptOut');
      expect(a.secondary).not.toContain('clearOptOut');
    }
  });

  it('never offers Clear opt-out for a customer who is not opted out', () => {
    const access = customerAccess('admin');
    expect(headerActions(access, { optedOut: false }).menu).toEqual(['delete']);
    expect(headerActions(access).menu).toEqual(['delete']);
  });

  it('never offers Clear opt-out without manageConsent', () => {
    for (const role of ['agent', 'team_leader', 'viewer', null] as const) {
      const a = headerActions(customerAccess(role), { optedOut: true });
      expect([...a.bar, ...a.secondary, ...a.menu]).not.toContain(
        'clearOptOut'
      );
    }
    const noConsent = { ...customerAccess('admin'), manageConsent: false };
    expect(headerActions(noConsent, { optedOut: true }).menu).toEqual([
      'delete',
    ]);
  });

  it('shows nothing that acts while the role is loading', () => {
    expect(headerActions(customerAccess(null))).toEqual({
      bar: ['whatsapp'],
      secondary: [],
      menu: [],
    });
  });
});

describe('dealsFromRead', () => {
  it('never takes an error for an empty list', () => {
    expect(dealsFromRead({ data: null, error: { message: 'timeout' } })).toBe(
      'failed'
    );
    expect(dealsFromRead({ data: [], error: { message: 'x' } })).toBe('failed');
    expect(dealsFromRead({ data: null, error: null })).toBe('failed');
  });
  it('gives the rows of a good read', () => {
    const rows = [{ id: 'd1', title: 'T', value: 1 }];
    expect(dealsFromRead({ data: rows, error: null })).toBe(rows);
    expect(dealsFromRead({ data: [], error: null })).toEqual([]);
  });
});

describe('dealRows', () => {
  it('formats value in the deal or default currency, open deals first', () => {
    const rows = dealRows(
      [
        { id: 'a', title: 'Won one', value: 5, status: 'won', stage: null },
        {
          id: 'b',
          title: 'Open one',
          value: null,
          currency: null,
          status: 'open',
          stage: { name: 'Docs', color: '#f00' },
        },
      ],
      'AED'
    );
    expect(rows.map((r) => [r.id, r.outcome, r.stage])).toEqual([
      ['b', null, 'Docs'],
      ['a', 'won', null],
    ]);
    expect(rows[0].value).toMatch(/0/);
    expect(rows[0].value).toMatch(/AED|د\.إ/);
  });
});
