import { describe, expect, it } from 'vitest';
import type { AccountRole } from '@/lib/auth/roles';
import {
  isReplyAssigneeRefusal,
  keepReplyAssignee,
  ReplyAssigneeRefusedError,
  replyAssigneeOptions,
  resolveReplyAssignee,
} from './reply-assignee';

const person = (
  userId: string,
  role: AccountRole,
  name: string,
  extra: { deactivated_at?: string | null; email?: string } = {}
) => ({
  user_id: userId,
  full_name: name,
  email: extra.email ?? `${userId}@example.test`,
  account_role: role,
  deactivated_at: extra.deactivated_at ?? null,
});

const members = [
  person('u-agent', 'agent', 'Zainab Agent'),
  person('u-leader', 'team_leader', 'Layla Leader'),
  person('u-admin', 'admin', 'Adam Admin'),
  person('u-owner', 'owner', 'Omar Owner'),
  person('u-viewer', 'viewer', 'Victor Viewer'),
  person('u-guest', 'bank_guest', 'Bina Guest'),
  person('u-gone', 'agent', 'Gina Gone', {
    deactivated_at: '2026-11-01T00:00:00Z',
  }),
];

describe('replyAssigneeOptions', () => {
  it('offers live agents, team leaders, admins and the owner', () => {
    const ids = replyAssigneeOptions(members).map((o) => o.userId);
    expect(ids).toEqual(
      expect.arrayContaining(['u-agent', 'u-leader', 'u-admin', 'u-owner'])
    );
  });

  it('never offers a viewer, a bank guest or a deactivated person', () => {
    const ids = replyAssigneeOptions(members).map((o) => o.userId);
    expect(ids).not.toContain('u-viewer');
    expect(ids).not.toContain('u-guest');
    expect(ids).not.toContain('u-gone');
    expect(ids).toHaveLength(4);
  });

  // Fails closed: the offer is the role ladder's "agent and up", never a
  // list of roles to leave out.
  it('never offers a role the ladder does not know, or a missing one', () => {
    const { account_role: _r, ...noRole } = person('u-x', 'agent', 'X');
    void _r;
    const odd = person('u-y', 'superuser' as AccountRole, 'Y');
    expect(replyAssigneeOptions([noRole, odd])).toEqual([]);
  });

  it('sorts by display name', () => {
    expect(replyAssigneeOptions(members).map((o) => o.name)).toEqual([
      'Adam Admin',
      'Layla Leader',
      'Omar Owner',
      'Zainab Agent',
    ]);
  });

  it('names a person by email when they have no full name', () => {
    const options = replyAssigneeOptions([
      person('u-1', 'agent', '', { email: 'nameless@example.test' }),
      person('u-2', 'agent', '   ', { email: 'blank@example.test' }),
    ]);
    expect(options).toEqual([
      { userId: 'u-2', name: 'blank@example.test' },
      { userId: 'u-1', name: 'nameless@example.test' },
    ]);
  });
});

describe('keepReplyAssignee', () => {
  const options = replyAssigneeOptions(members);

  it('keeps an id that is still on offer', () => {
    expect(keepReplyAssignee('u-leader', options)).toBe('u-leader');
  });

  it('drops an id that is not on offer', () => {
    expect(keepReplyAssignee('u-viewer', options)).toBeNull();
    expect(keepReplyAssignee('u-gone', options)).toBeNull();
    expect(keepReplyAssignee('nobody', options)).toBeNull();
  });

  it('drops an empty id', () => {
    expect(keepReplyAssignee('', options)).toBeNull();
    expect(keepReplyAssignee(null, options)).toBeNull();
    expect(keepReplyAssignee(undefined, options)).toBeNull();
  });
});

describe('resolveReplyAssignee', () => {
  it('keeps someone who is on offer', () => {
    expect(resolveReplyAssignee('u-agent', members)).toEqual({
      id: 'u-agent',
      dropped: false,
      draft: 'u-agent',
    });
  });

  it('reads someone who left, or is a viewer now, as nobody and says so', () => {
    const gone = { id: null, dropped: true, draft: null };
    expect(resolveReplyAssignee('u-gone', members)).toEqual(gone);
    expect(resolveReplyAssignee('u-viewer', members)).toEqual(gone);
    expect(resolveReplyAssignee('not-in-this-workspace', members)).toEqual(
      gone
    );
  });

  // The picker cannot name anyone without the list, so no broadcast may
  // be created for them either (a hidden person was once still sent).
  it('names nobody while the members list is not in', () => {
    const { id, dropped } = resolveReplyAssignee('u-agent', []);
    expect(id).toBeNull();
    expect(dropped).toBe(false);
  });

  // A save before the list arrived, or after its read failed, once wiped
  // the person from the draft although they could still take chats.
  it('a draft saved without the list keeps its stored choice', () => {
    expect(resolveReplyAssignee('u-agent', []).draft).toBe('u-agent');
    expect(resolveReplyAssignee('u-gone', []).draft).toBe('u-gone');
    expect(resolveReplyAssignee(null, []).draft).toBeNull();
    expect(resolveReplyAssignee('', []).draft).toBeNull();
  });

  it('calls nothing dropped when nobody was chosen', () => {
    const nobody = { id: null, dropped: false, draft: null };
    expect(resolveReplyAssignee(null, members)).toEqual(nobody);
    expect(resolveReplyAssignee('', members)).toEqual(nobody);
  });
});

describe('isReplyAssigneeRefusal', () => {
  const refusal = {
    code: '42501',
    message:
      'new row violates row-level security policy "broadcasts_reply_assignee_insert" for table "broadcasts"',
  };

  it("knows the row rule's refusal", () => {
    expect(isReplyAssigneeRefusal(refusal)).toBe(true);
  });

  it('is not any other refusal of the same table', () => {
    expect(
      isReplyAssigneeRefusal({
        code: '42501',
        message:
          'new row violates row-level security policy for table "broadcasts"',
      })
    ).toBe(false);
    expect(
      isReplyAssigneeRefusal({
        code: '42501',
        message:
          'new row violates row-level security policy "broadcasts_same_account_insert" for table "broadcasts"',
      })
    ).toBe(false);
    expect(isReplyAssigneeRefusal({ ...refusal, code: '23505' })).toBe(false);
  });

  it('is false for no error at all', () => {
    expect(isReplyAssigneeRefusal(null)).toBe(false);
    expect(isReplyAssigneeRefusal(undefined)).toBe(false);
    expect(isReplyAssigneeRefusal({ message: null })).toBe(false);
  });

  it('has an error of its own for the wizard to recognise', () => {
    const err = new ReplyAssigneeRefusedError();
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(ReplyAssigneeRefusedError);
    expect(err.name).toBe('ReplyAssigneeRefusedError');
  });
});
