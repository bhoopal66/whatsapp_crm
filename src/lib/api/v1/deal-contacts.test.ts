import { expect, it } from 'vitest';

import { serializeDealContact } from './deal-contacts';

const people = {
  userOfProfile: new Map(),
  nameOfUser: new Map([['u1', 'Omar Agent']]),
};
const row = {
  deal_id: 'd',
  contact_id: 'c',
  role: 'champion',
  added_by: 'u1',
  created_at: 't1',
  updated_at: 't2',
};

it('names who added the contact, null for the API', () => {
  expect(serializeDealContact(row, people)).toEqual({
    contact_id: 'c',
    role: 'champion',
    added_by: { user_id: 'u1', name: 'Omar Agent' },
    created_at: 't1',
    updated_at: 't2',
  });
  expect(
    serializeDealContact({ ...row, added_by: null }, people)?.added_by
  ).toBeNull();
});

it('leaves out a row with an unknown role', () => {
  expect(serializeDealContact({ ...row, role: 'boss' }, people)).toBeNull();
});
