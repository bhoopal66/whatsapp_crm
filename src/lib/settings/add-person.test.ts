import { describe, expect, it, vi } from 'vitest';

import { memberWhatsappRequestPhone } from './member-whatsapp-number';
import { EMAIL_HAS_LOGIN } from '@/lib/account/add-member';
import { MAX_MEMBER_NAME_LENGTH } from '@/lib/account/member-details';

import {
  addedPersonName,
  addPersonBody,
  type AddPersonForm,
  addPersonProblems,
  canSubmitAddPerson,
  emptyAddPersonForm,
  type FetchLike,
  followUpsNeeded,
  isEmailHasLogin,
  loginDetailsText,
  nextAddPersonForm,
  parseTeams,
  runAddPersonFollowUps,
  teamMembershipPatch,
  wasLoginCreated,
} from './add-person';

function form(extra: Partial<AddPersonForm> = {}): AddPersonForm {
  return {
    ...emptyAddPersonForm('Abcdefgh2345'),
    fullName: 'Sara Ahmed',
    email: 'sara@example.com',
    ...extra,
  };
}

describe('emptyAddPersonForm', () => {
  it('starts as an agent in the default department, with no team', () => {
    expect(emptyAddPersonForm('pw-123456')).toEqual({
      fullName: '',
      email: '',
      role: 'agent',
      bankCode: '',
      teamId: null,
      department: 'sales',
      password: 'pw-123456',
      whatsappNumber: '',
    });
  });
});

describe('addPersonProblems', () => {
  it('finds nothing wrong with a complete form', () => {
    expect(addPersonProblems(form())).toEqual({
      name: null,
      email: null,
      password: null,
      bank: null,
      whatsapp: null,
    });
    expect(canSubmitAddPerson(form())).toBe(true);
  });

  it('requires a name, and a blank one counts as none', () => {
    expect(addPersonProblems(form({ fullName: '' })).name).toBe('nameRequired');
    expect(addPersonProblems(form({ fullName: '   ' })).name).toBe(
      'nameRequired'
    );
    expect(canSubmitAddPerson(form({ fullName: '  ' }))).toBe(false);
  });

  it('caps the name at the server limit, after trimming', () => {
    const max = 'a'.repeat(MAX_MEMBER_NAME_LENGTH);
    expect(addPersonProblems(form({ fullName: ` ${max} ` })).name).toBeNull();
    expect(addPersonProblems(form({ fullName: `${max}a` })).name).toBe(
      'nameTooLong'
    );
    expect(canSubmitAddPerson(form({ fullName: `${max}a` }))).toBe(false);
  });

  it('checks the email with the member-details rule', () => {
    expect(addPersonProblems(form({ email: ' ' })).email).toBe('emailRequired');
    expect(addPersonProblems(form({ email: 'sara@' })).email).toBe(
      'emailInvalid'
    );
    expect(addPersonProblems(form({ email: ' Sara@Example.COM ' })).email).toBe(
      null
    );
    expect(canSubmitAddPerson(form({ email: 'nope' }))).toBe(false);
  });

  it('wants a password of at least 8 characters, as typed', () => {
    expect(addPersonProblems(form({ password: '1234567' })).password).toBe(
      'passwordTooShort'
    );
    expect(addPersonProblems(form({ password: '12345678' })).password).toBe(
      null
    );
    expect(canSubmitAddPerson(form({ password: '' }))).toBe(false);
  });

  it('wants a bank only for a bank guest', () => {
    expect(addPersonProblems(form({ role: 'bank_guest' })).bank).toBe(
      'bankRequired'
    );
    expect(
      addPersonProblems(form({ role: 'bank_guest', bankCode: '  ' })).bank
    ).toBe('bankRequired');
    expect(
      canSubmitAddPerson(form({ role: 'bank_guest', bankCode: 'Mashreq' }))
    ).toBe(true);
    expect(addPersonProblems(form({ role: 'agent' })).bank).toBeNull();
  });
});

describe('addPersonBody', () => {
  it('trims the name, trims and lower-cases the email, always sends both', () => {
    expect(
      addPersonBody(
        form({
          fullName: '  Sara Ahmed ',
          email: ' Sara@Example.COM ',
          role: 'team_leader',
          bankCode: 'ignored',
        })
      )
    ).toEqual({
      email: 'sara@example.com',
      role: 'team_leader',
      full_name: 'Sara Ahmed',
      password: 'Abcdefgh2345',
    });
  });

  it('sends the bank, trimmed, only for a guest, under the key the route reads', () => {
    expect(
      addPersonBody(form({ role: 'bank_guest', bankCode: ' Mashreq ' }))
    ).toEqual({
      email: 'sara@example.com',
      role: 'bank_guest',
      full_name: 'Sara Ahmed',
      password: 'Abcdefgh2345',
      bankCode: 'Mashreq',
    });
  });

  it('keeps the password exactly as typed', () => {
    expect(addPersonBody(form({ password: ' a b c d ' })).password).toBe(
      ' a b c d '
    );
  });
});

describe('isEmailHasLogin', () => {
  it('matches only the 409 with that exact answer', () => {
    expect(isEmailHasLogin(409, EMAIL_HAS_LOGIN)).toBe(true);
    expect(isEmailHasLogin(400, EMAIL_HAS_LOGIN)).toBe(false);
    expect(isEmailHasLogin(409, 'This person is already a member')).toBe(false);
    expect(isEmailHasLogin(409, undefined)).toBe(false);
  });
});

describe('wasLoginCreated', () => {
  it('is true only for an explicit created: true', () => {
    expect(wasLoginCreated({ member: {}, created: true })).toBe(true);
  });

  it('shows no password when the answer does not say a login was made', () => {
    for (const payload of [
      { member: {}, created: false },
      { member: {} },
      { member: {}, created: null },
      { member: {}, created: 'true' },
      { member: {}, created: 1 },
      null,
      undefined,
      'created',
    ]) {
      expect(wasLoginCreated(payload)).toBe(false);
    }
  });
});

describe('addedPersonName', () => {
  const typed = { full_name: 'Typed Name', email: 'typed@example.com' };

  it('uses the name the server holds', () => {
    expect(addedPersonName(true, { full_name: ' Sara Ahmed ' }, typed)).toBe(
      'Sara Ahmed'
    );
    expect(addedPersonName(false, { full_name: 'Their Own' }, typed)).toBe(
      'Their Own'
    );
  });

  it('falls back to the typed name only for a login it just made', () => {
    expect(addedPersonName(true, { full_name: '' }, typed)).toBe('Typed Name');
  });

  it('never shows the typed name for a login that already existed', () => {
    expect(
      addedPersonName(false, { full_name: '', email: 'own@example.com' }, typed)
    ).toBe('own@example.com');
    expect(addedPersonName(false, { full_name: null }, typed)).toBe(
      'typed@example.com'
    );
  });
});

describe('loginDetailsText', () => {
  it('is three labelled lines', () => {
    expect(
      loginDetailsText(
        {
          signInUrl: 'https://crm.example/login',
          email: 'sara@example.com',
          password: 'Abcdefgh2345',
        },
        { signInPage: 'Sign-in page', email: 'Email', password: 'Password' }
      )
    ).toBe(
      'Sign-in page: https://crm.example/login\nEmail: sara@example.com\nPassword: Abcdefgh2345'
    );
  });
});

describe('teamMembershipPatch', () => {
  it('adds the person and states the list it was based on', () => {
    expect(teamMembershipPatch({ member_ids: ['a', 'b'] }, 'u')).toEqual({
      member_ids: ['a', 'b', 'u'],
      expected_member_ids: ['a', 'b'],
    });
  });

  it('sends nothing when they are already in', () => {
    expect(teamMembershipPatch({ member_ids: ['a', 'u'] }, 'u')).toBeNull();
  });

  it('does not share arrays with the team it was given', () => {
    const team = { member_ids: ['a'] };
    const patch = teamMembershipPatch(team, 'u')!;
    patch.expected_member_ids.push('x');
    expect(team.member_ids).toEqual(['a']);
  });
});

describe('followUpsNeeded', () => {
  it('needs nothing for the defaults', () => {
    expect(followUpsNeeded(form())).toEqual({
      department: false,
      team: false,
      whatsapp: false,
    });
  });

  it('needs the department only when it is not the default', () => {
    expect(followUpsNeeded(form({ department: 'hr' })).department).toBe(true);
    expect(followUpsNeeded(form({ department: 'sales' })).department).toBe(
      false
    );
  });

  it('needs the team only when one is chosen', () => {
    expect(followUpsNeeded(form({ teamId: 't1' })).team).toBe(true);
  });

  it('needs neither for a bank guest', () => {
    expect(
      followUpsNeeded(
        form({ role: 'bank_guest', department: 'hr', teamId: 't1' })
      )
    ).toEqual({ department: false, team: false, whatsapp: false });
  });

  it('needs the number only when a valid one is typed, for every role', () => {
    expect(followUpsNeeded(form({ whatsappNumber: '' })).whatsapp).toBe(false);
    expect(followUpsNeeded(form({ whatsappNumber: '  ' })).whatsapp).toBe(
      false
    );
    expect(
      followUpsNeeded(form({ whatsappNumber: '+971 50 123 4567' })).whatsapp
    ).toBe(true);
    expect(
      followUpsNeeded(
        form({ role: 'bank_guest', whatsappNumber: '+971 50 123 4567' })
      )
    ).toEqual({ department: false, team: false, whatsapp: true });
  });
});

describe('whatsapp number problem', () => {
  it('accepts blank and a valid number, refuses a short one', () => {
    expect(addPersonProblems(form({ whatsappNumber: '' })).whatsapp).toBeNull();
    expect(
      addPersonProblems(form({ whatsappNumber: '+971 50 123 4567' })).whatsapp
    ).toBeNull();
    const bad = form({ whatsappNumber: '12' });
    expect(addPersonProblems(bad).whatsapp).toBe('whatsappInvalid');
    expect(canSubmitAddPerson(bad)).toBe(false);
  });
});

describe('nextAddPersonForm', () => {
  it('clears who they are, gives a new password, keeps role, team and department', () => {
    const generate = vi.fn(() => 'NewPassword99');
    expect(
      nextAddPersonForm(
        form({
          role: 'team_leader',
          teamId: 't1',
          department: 'hr',
          bankCode: 'x',
          whatsappNumber: '+971 50 123 4567',
        }),
        generate
      )
    ).toEqual({
      fullName: '',
      email: '',
      role: 'team_leader',
      bankCode: '',
      teamId: 't1',
      department: 'hr',
      password: 'NewPassword99',
      whatsappNumber: '',
    });
    expect(generate).toHaveBeenCalledOnce();
  });
});

describe('parseTeams', () => {
  it('reads the route answer', () => {
    expect(
      parseTeams({
        teams: [
          {
            id: 't1',
            name: 'Sales A',
            leader_user_id: null,
            member_ids: ['a'],
            channel_ids: [],
          },
        ],
      })
    ).toEqual([{ id: 't1', name: 'Sales A', member_ids: ['a'] }]);
    expect(parseTeams({ teams: [] })).toEqual([]);
  });

  it('refuses anything else', () => {
    expect(parseTeams(null)).toBeNull();
    expect(parseTeams({ error: 'Failed to load teams' })).toBeNull();
    expect(parseTeams({ teams: [{ id: 't1', name: 'x' }] })).toBeNull();
  });
});

// ---- follow-ups -------------------------------------------------------

type Call = { url: string; init?: RequestInit };

function answer(status: number, body: unknown = {}) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

/** A fetch that answers from a queue and records each call. */
function fakeFetch(answers: (ReturnType<typeof answer> | Error)[]) {
  const calls: Call[] = [];
  const fetcher: FetchLike = async (url, init) => {
    calls.push({ url, init });
    const next = answers.shift();
    if (!next) throw new Error(`unexpected call to ${url}`);
    if (next instanceof Error) throw next;
    return next;
  };
  return { fetcher, calls };
}

const teams = (member_ids: string[]) => ({
  teams: [
    {
      id: 't1',
      name: 'Sales A',
      leader_user_id: null,
      member_ids,
      channel_ids: [],
    },
  ],
});

const bodyOf = (call: Call) => JSON.parse(String(call.init?.body));

describe('runAddPersonFollowUps', () => {
  it('makes no call when nothing is needed', async () => {
    const { fetcher, calls } = fakeFetch([]);
    expect(await runAddPersonFollowUps(fetcher, form(), 'u1')).toEqual({
      department: 'notNeeded',
      team: 'notNeeded',
      whatsapp: 'notNeeded',
      teamName: null,
      teamChanged: false,
    });
    expect(calls).toEqual([]);
  });

  it('sets the department with the roster row save', async () => {
    const { fetcher, calls } = fakeFetch([answer(200)]);
    const out = await runAddPersonFollowUps(
      fetcher,
      form({ department: 'hr' }),
      'u 1'
    );
    expect(out.department).toBe('done');
    expect(calls[0].url).toBe('/api/account/members/u%201');
    expect(calls[0].init?.method).toBe('PATCH');
    expect(bodyOf(calls[0])).toEqual({ department: 'hr' });
  });

  it('reports a refused or unreachable department save as failed', async () => {
    const refused = fakeFetch([answer(403, { error: 'no' })]);
    expect(
      (
        await runAddPersonFollowUps(
          refused.fetcher,
          form({ department: 'it' }),
          'u1'
        )
      ).department
    ).toBe('failed');
    const offline = fakeFetch([new Error('offline')]);
    expect(
      (
        await runAddPersonFollowUps(
          offline.fetcher,
          form({ department: 'it' }),
          'u1'
        )
      ).department
    ).toBe('failed');
  });

  it('reads the team fresh and saves it with the person added', async () => {
    const { fetcher, calls } = fakeFetch([
      answer(200, teams(['a'])),
      answer(200),
    ]);
    expect(
      await runAddPersonFollowUps(fetcher, form({ teamId: 't1' }), 'u1')
    ).toEqual({
      department: 'notNeeded',
      team: 'done',
      whatsapp: 'notNeeded',
      teamName: 'Sales A',
      teamChanged: true,
    });
    expect(calls[0].url).toBe('/api/account/teams');
    expect(calls[0].init?.cache).toBe('no-store');
    expect(calls[1].url).toBe('/api/account/teams/t1');
    expect(bodyOf(calls[1])).toEqual({
      member_ids: ['a', 'u1'],
      expected_member_ids: ['a'],
    });
  });

  it('sends nothing when they are already in the team', async () => {
    const { fetcher, calls } = fakeFetch([answer(200, teams(['u1']))]);
    const out = await runAddPersonFollowUps(
      fetcher,
      form({ teamId: 't1' }),
      'u1'
    );
    expect(out).toMatchObject({ team: 'done', teamChanged: false });
    expect(calls).toHaveLength(1);
  });

  it('re-reads and tries once more when the team changed meanwhile', async () => {
    const { fetcher, calls } = fakeFetch([
      answer(200, teams(['a'])),
      answer(409, { code: 'members_changed' }),
      answer(200, teams(['a', 'b'])),
      answer(200),
    ]);
    const out = await runAddPersonFollowUps(
      fetcher,
      form({ teamId: 't1' }),
      'u1'
    );
    expect(out).toMatchObject({ team: 'done', teamChanged: true });
    expect(bodyOf(calls[3])).toEqual({
      member_ids: ['a', 'b', 'u1'],
      expected_member_ids: ['a', 'b'],
    });
  });

  it('gives up after the second clash', async () => {
    const { fetcher, calls } = fakeFetch([
      answer(200, teams(['a'])),
      answer(409, { code: 'members_changed' }),
      answer(200, teams(['a', 'b'])),
      answer(409, { code: 'members_changed' }),
    ]);
    const out = await runAddPersonFollowUps(
      fetcher,
      form({ teamId: 't1' }),
      'u1'
    );
    expect(out).toMatchObject({ team: 'failed', teamName: 'Sales A' });
    expect(calls).toHaveLength(4);
  });

  it('does not retry any other refusal', async () => {
    const { fetcher, calls } = fakeFetch([
      answer(200, teams(['a'])),
      answer(409, {
        error: 'Someone you selected is already in another team.',
      }),
    ]);
    const out = await runAddPersonFollowUps(
      fetcher,
      form({ teamId: 't1' }),
      'u1'
    );
    expect(out.team).toBe('failed');
    expect(calls).toHaveLength(2);
  });

  it('fails when the team is gone or the list cannot be read', async () => {
    const gone = fakeFetch([answer(200, { teams: [] })]);
    expect(
      (await runAddPersonFollowUps(gone.fetcher, form({ teamId: 't1' }), 'u1'))
        .team
    ).toBe('failed');
    const broken = fakeFetch([answer(500, { error: 'Failed to load teams' })]);
    expect(
      (
        await runAddPersonFollowUps(
          broken.fetcher,
          form({ teamId: 't1' }),
          'u1'
        )
      ).team
    ).toBe('failed');
  });

  it('runs the department first, then the team, and one failing leaves the other', async () => {
    const { fetcher, calls } = fakeFetch([
      answer(500),
      answer(200, teams([])),
      answer(200),
    ]);
    const out = await runAddPersonFollowUps(
      fetcher,
      form({ teamId: 't1', department: 'accounts' }),
      'u1'
    );
    expect(out).toMatchObject({ department: 'failed', team: 'done' });
    expect(calls.map((c) => c.url)).toEqual([
      '/api/account/members/u1',
      '/api/account/teams',
      '/api/account/teams/t1',
    ]);
  });

  it('runs neither for a bank guest', async () => {
    const { fetcher, calls } = fakeFetch([]);
    await runAddPersonFollowUps(
      fetcher,
      form({
        role: 'bank_guest',
        bankCode: 'X',
        teamId: 't1',
        department: 'hr',
      }),
      'u1'
    );
    expect(calls).toEqual([]);
  });

  it('saves the number last, with one PUT of the normalised phone', async () => {
    const { fetcher, calls } = fakeFetch([answer(200), answer(200)]);
    const out = await runAddPersonFollowUps(
      fetcher,
      form({ department: 'hr', whatsappNumber: '+971 50 123 4567' }),
      'u/1'
    );
    expect(out.department).toBe('done');
    expect(out.whatsapp).toBe('done');
    expect(calls).toHaveLength(2);
    expect(calls[1].url).toBe('/api/account/members/u%2F1/whatsapp-number');
    expect(calls[1].init?.method).toBe('PUT');
    expect(calls[1].init?.headers).toEqual({
      'Content-Type': 'application/json',
    });
    const expected = memberWhatsappRequestPhone('+971 50 123 4567');
    expect(expected.ok && expected.phone).toBeTruthy();
    expect(bodyOf(calls[1])).toEqual({
      phone: expected.ok ? expected.phone : null,
    });
  });

  it('reports a refused number as failed', async () => {
    const { fetcher } = fakeFetch([answer(400)]);
    const out = await runAddPersonFollowUps(
      fetcher,
      form({ whatsappNumber: '+971 50 123 4567' }),
      'u1'
    );
    expect(out.whatsapp).toBe('failed');
  });

  it('reports a thrown fetch as failed and leaves the others alone', async () => {
    const { fetcher } = fakeFetch([answer(200), new Error('offline')]);
    const out = await runAddPersonFollowUps(
      fetcher,
      form({ department: 'hr', whatsappNumber: '+971 50 123 4567' }),
      'u1'
    );
    expect(out).toMatchObject({
      department: 'done',
      team: 'notNeeded',
      whatsapp: 'failed',
    });
  });

  it('sends the number for a bank guest too', async () => {
    const { fetcher, calls } = fakeFetch([answer(200)]);
    const out = await runAddPersonFollowUps(
      fetcher,
      form({
        role: 'bank_guest',
        bankCode: 'X',
        whatsappNumber: '+971 50 123 4567',
      }),
      'u1'
    );
    expect(out.whatsapp).toBe('done');
    expect(calls).toHaveLength(1);
  });
});
