import { describe, expect, it } from 'vitest';
import type { AccountRole } from '@/lib/auth/roles';
import { keepReplyAssignee, replyAssigneeOptions } from './reply-assignee';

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

  it('never offers someone whose role is unknown', () => {
    const { account_role: _r, ...noRole } = person('u-x', 'agent', 'X');
    void _r;
    expect(replyAssigneeOptions([noRole])).toEqual([]);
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
