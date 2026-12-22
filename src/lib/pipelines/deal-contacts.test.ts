import { expect, it } from 'vitest';

import { DEAL_CONTACT_ROLES, isDealContactRole } from './deal-contacts';

it('isDealContactRole', () => {
  expect(isDealContactRole('champion')).toBe(true);
  expect(isDealContactRole('boss')).toBe(false);
});

it('DEAL_CONTACT_ROLES matches 465s CHECK', async () => {
  const { readFileSync } = await import('node:fs');
  const sql = readFileSync('supabase/migrations/465_deal_contacts.sql', 'utf8');
  const m = /CHECK \(role IN \(([^)]*)\)\)/.exec(sql);
  expect(m).not.toBeNull();
  const got = [...m![1].matchAll(/'([a-z_]+)'/g)].map((x) => x[1]);
  expect(got).toEqual([...DEAL_CONTACT_ROLES]);
});
