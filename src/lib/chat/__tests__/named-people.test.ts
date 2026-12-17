import { describe, expect, it } from 'vitest';

import { namedPeople } from '../named-people';

const people = new Map([
  ['ann', { listed: true }],
  ['cy', { listed: false }],
]);
const split = (kind: Parameters<typeof namedPeople>[0], ids: string[]) =>
  namedPeople(kind, ids, (id) => id, people);

describe('namedPeople', () => {
  it('an announcement channel names the listed people and counts the rest', () => {
    expect(split('team', ['ANN', 'cy'])).toEqual({ named: ['ANN'], others: 1 });
  });

  it('a private channel, a deal room and a DM name everybody', () => {
    for (const kind of ['private', 'deal_room', 'dm'] as const)
      expect(split(kind, ['ann', 'cy']), kind).toEqual({
        named: ['ann', 'cy'],
        others: 0,
      });
  });

  it('counts somebody who is missing from the people list', () => {
    for (const kind of ['team', 'private'] as const)
      expect(split(kind, ['ann', 'gone']), kind).toEqual({
        named: ['ann'],
        others: 1,
      });
  });
});
