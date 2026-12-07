import { describe, expect, it } from 'vitest';

import { buildRoster } from './members';

const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const L = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const GONE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const T1 = '11111111-1111-4111-8111-111111111111';
const T2 = '22222222-2222-4222-8222-222222222222';

const profiles = [
  { user_id: B, full_name: 'Sara', account_role: 'agent' },
  { user_id: A, full_name: 'Omar', account_role: 'agent' },
  { user_id: L, full_name: 'Huda', account_role: 'team_leader' },
];
const teams = [
  { id: T1, name: 'North', leader_user_id: L },
  { id: T2, name: 'South', leader_user_id: GONE },
];
const memberships = [
  { team_id: T1, user_id: A },
  { team_id: T2, user_id: B },
];

describe('buildRoster', () => {
  it('names each person, their team and its leader, by name', () => {
    expect(buildRoster(profiles, teams, memberships)).toEqual([
      {
        user_id: L,
        name: 'Huda',
        role: 'team_leader',
        team: null,
        leads: [{ id: T1, name: 'North' }],
      },
      {
        user_id: A,
        name: 'Omar',
        role: 'agent',
        team: {
          id: T1,
          name: 'North',
          leader: { user_id: L, name: 'Huda' },
        },
        leads: [],
      },
      {
        user_id: B,
        name: 'Sara',
        role: 'agent',
        // The leader is not on the roster (deactivated): no one to report to.
        team: { id: T2, name: 'South', leader: null },
        leads: [],
      },
    ]);
  });

  it('leaves out guests and anything but the roster columns', () => {
    const out = buildRoster(
      [
        ...profiles,
        { user_id: GONE, full_name: 'Bank', account_role: 'bank_guest' },
        {
          user_id: '33333333-3333-4333-8333-333333333333',
          full_name: null,
          account_role: 'viewer',
          email: 'x@y.z',
          phone: '+971',
        },
      ],
      teams,
      memberships
    );
    expect(out.map((m) => m.name)).toEqual(['Huda', 'Omar', 'Sara', null]);
    // GONE (a guest) leads T2, and Sara is in T2: never named as her leader.
    expect(out.find((m) => m.user_id === B)?.team?.leader).toBeNull();
    for (const m of out)
      expect(Object.keys(m).sort()).toEqual([
        'leads',
        'name',
        'role',
        'team',
        'user_id',
      ]);
  });

  it('ignores a membership in a team it was not given', () => {
    const [omar] = buildRoster(
      [profiles[1]],
      [],
      [{ team_id: T1, user_id: A }]
    );
    expect(omar.team).toBeNull();
  });
});
