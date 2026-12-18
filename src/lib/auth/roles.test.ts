import { describe, expect, it } from 'vitest';
import {
  ACCOUNT_ROLES,
  ASSIGNABLE_ROLES,
  STAFF_ROLES,
  type AccountRole,
  canDeleteAccount,
  canDownloadRecording,
  canLeadTeam,
  canManageTeams,
  canEditSettings,
  canManageReportAccess,
  canGrantRole,
  canInviteMembers,
  canManageMembers,
  canSendMessages,
  canWriteChatNotes,
  canCreateTasks,
  grantableRoles,
  canTransferOwnership,
  canUseMeetings,
  canCreateMeetings,
  canArchiveWorkspace,
  canExportReports,
  canChangePasswordOf,
  canRemoveMember,
  canEditDetailsOf,
  canViewOnly,
  canCreateGroups,
  canSyncGroups,
  canDeleteGroups,
  canOverrideGroupConsent,
  canViewAllCalls,
  canViewAllGroups,
  canViewUnroutedCalls,
  canImportWhatsAppHistory,
  hasMinRole,
  isBankGuest,
  isAccountRole,
  roleRank,
  canDismissAnyChangeCheck,
} from './roles';

describe('roleRank', () => {
  it('orders owner > admin > agent > viewer', () => {
    expect(roleRank('owner')).toBeGreaterThan(roleRank('admin'));
    expect(roleRank('admin')).toBeGreaterThan(roleRank('agent'));
    expect(roleRank('agent')).toBeGreaterThan(roleRank('viewer'));
  });

  it("matches the SQL helper's numeric mapping", () => {
    // Keep these in lockstep with `is_account_member`'s CASE
    // expression — most recently rewritten in migration 044, which
    // inserted `team_leader` between agent and admin and pushed the
    // two ranks above it up by one.
    expect(roleRank('owner')).toBe(5);
    expect(roleRank('admin')).toBe(4);
    expect(roleRank('team_leader')).toBe(3);
    expect(roleRank('agent')).toBe(2);
    expect(roleRank('viewer')).toBe(1);
  });
});

describe('hasMinRole', () => {
  it('returns true when role meets the threshold', () => {
    expect(hasMinRole('owner', 'viewer')).toBe(true);
    expect(hasMinRole('admin', 'agent')).toBe(true);
    expect(hasMinRole('agent', 'agent')).toBe(true);
  });

  it('returns false when role is below the threshold', () => {
    expect(hasMinRole('viewer', 'agent')).toBe(false);
    expect(hasMinRole('agent', 'admin')).toBe(false);
    expect(hasMinRole('admin', 'owner')).toBe(false);
  });

  // The full matrix — useful as a regression net if anyone reshuffles
  // the rank table.
  it.each<[AccountRole, AccountRole, boolean]>([
    ['owner', 'owner', true],
    ['owner', 'admin', true],
    ['owner', 'agent', true],
    ['owner', 'viewer', true],
    ['admin', 'owner', false],
    ['admin', 'admin', true],
    ['admin', 'agent', true],
    ['admin', 'viewer', true],
    ['agent', 'owner', false],
    ['agent', 'admin', false],
    ['agent', 'agent', true],
    ['agent', 'viewer', true],
    ['viewer', 'owner', false],
    ['viewer', 'admin', false],
    ['viewer', 'agent', false],
    ['viewer', 'viewer', true],
  ])('%s vs min %s → %s', (role, min, expected) => {
    expect(hasMinRole(role, min)).toBe(expected);
  });
});

describe('isAccountRole', () => {
  it('accepts every value in ACCOUNT_ROLES', () => {
    for (const role of ACCOUNT_ROLES) {
      expect(isAccountRole(role)).toBe(true);
    }
  });

  it('rejects garbage / case mismatch / non-strings', () => {
    expect(isAccountRole('Owner')).toBe(false);
    expect(isAccountRole('')).toBe(false);
    expect(isAccountRole(null)).toBe(false);
    expect(isAccountRole(undefined)).toBe(false);
    expect(isAccountRole(123)).toBe(false);
    expect(isAccountRole('superuser')).toBe(false);
  });
});

describe('capability predicates', () => {
  it('canManageMembers: admin+ only', () => {
    expect(canManageMembers('owner')).toBe(true);
    expect(canManageMembers('admin')).toBe(true);
    expect(canManageMembers('agent')).toBe(false);
    expect(canManageMembers('viewer')).toBe(false);
  });

  it('canDismissAnyChangeCheck: admin+ only', () => {
    expect(canDismissAnyChangeCheck('owner')).toBe(true);
    expect(canDismissAnyChangeCheck('admin')).toBe(true);
    expect(canDismissAnyChangeCheck('team_leader')).toBe(false);
    expect(canDismissAnyChangeCheck('agent')).toBe(false);
    expect(canDismissAnyChangeCheck('viewer')).toBe(false);
    expect(canDismissAnyChangeCheck('bank_guest')).toBe(false);
  });

  it('canEditSettings: admin+ only', () => {
    expect(canEditSettings('owner')).toBe(true);
    expect(canEditSettings('admin')).toBe(true);
    expect(canEditSettings('agent')).toBe(false);
    expect(canEditSettings('viewer')).toBe(false);
  });

  it('canManageReportAccess: owner only', () => {
    expect(canManageReportAccess('owner')).toBe(true);
    expect(canManageReportAccess('admin')).toBe(false);
    expect(canManageReportAccess('team_leader')).toBe(false);
    expect(canManageReportAccess('bank_guest')).toBe(false);
  });

  it('canSendMessages: agent+ only', () => {
    expect(canSendMessages('owner')).toBe(true);
    expect(canSendMessages('admin')).toBe(true);
    expect(canSendMessages('agent')).toBe(true);
    expect(canSendMessages('viewer')).toBe(false);
  });

  it('canCreateTasks: agent+ only, never a bank guest', () => {
    expect(canCreateTasks('owner')).toBe(true);
    expect(canCreateTasks('team_leader')).toBe(true);
    expect(canCreateTasks('agent')).toBe(true);
    expect(canCreateTasks('viewer')).toBe(false);
    expect(canCreateTasks('bank_guest')).toBe(false);
  });

  it('canWriteChatNotes: agent+ only, never a bank guest', () => {
    expect(canWriteChatNotes('owner')).toBe(true);
    expect(canWriteChatNotes('team_leader')).toBe(true);
    expect(canWriteChatNotes('agent')).toBe(true);
    expect(canWriteChatNotes('viewer')).toBe(false);
    expect(canWriteChatNotes('bank_guest')).toBe(false);
  });

  it('canViewOnly: viewer only', () => {
    expect(canViewOnly('owner')).toBe(false);
    expect(canViewOnly('admin')).toBe(false);
    expect(canViewOnly('agent')).toBe(false);
    expect(canViewOnly('viewer')).toBe(true);
  });

  it('canDeleteAccount: owner only', () => {
    expect(canDeleteAccount('owner')).toBe(true);
    expect(canDeleteAccount('admin')).toBe(false);
    expect(canDeleteAccount('agent')).toBe(false);
    expect(canDeleteAccount('viewer')).toBe(false);
  });

  it('canTransferOwnership: owner only', () => {
    expect(canTransferOwnership('owner')).toBe(true);
    expect(canTransferOwnership('admin')).toBe(false);
    expect(canTransferOwnership('agent')).toBe(false);
    expect(canTransferOwnership('viewer')).toBe(false);
  });

  it('canExportReports: owner only', () => {
    expect(canExportReports('owner')).toBe(true);
    for (const role of [
      'admin',
      'team_leader',
      'agent',
      'viewer',
      'bank_guest',
    ] as const) {
      expect(canExportReports(role)).toBe(false);
    }
  });

  it('canArchiveWorkspace: owner only', () => {
    expect(canArchiveWorkspace('owner')).toBe(true);
    for (const role of [
      'admin',
      'team_leader',
      'agent',
      'viewer',
      'bank_guest',
    ] as const) {
      expect(canArchiveWorkspace(role)).toBe(false);
    }
  });
});

describe('ASSIGNABLE_ROLES', () => {
  // Create-login, invite and the roster's role change all render this
  // list; team_leader used to be missing from two of them.
  it('is every role but owner, highest first, team_leader included', () => {
    expect([...ASSIGNABLE_ROLES]).toEqual(
      STAFF_ROLES.filter((r) => r !== 'owner').reverse()
    );
    expect(ASSIGNABLE_ROLES).toContain('team_leader');
  });

  it('never offers bank_guest: a guest is added with a bank code, not assigned', () => {
    expect(ASSIGNABLE_ROLES).not.toContain('bank_guest');
  });
});

describe('bank_guest (migrations 082/083)', () => {
  it('ranks below viewer, at 0, like current_role_rank()', () => {
    expect(roleRank('bank_guest')).toBe(0);
    expect(ACCOUNT_ROLES[0]).toBe('bank_guest');
    expect(hasMinRole('bank_guest', 'viewer')).toBe(false);
  });

  it('is the only role outside STAFF_ROLES', () => {
    expect(
      ACCOUNT_ROLES.filter(
        (r) => !(STAFF_ROLES as readonly string[]).includes(r)
      )
    ).toEqual(['bank_guest']);
    expect(isAccountRole('bank_guest')).toBe(true);
  });

  it('isBankGuest is true for the guest only', () => {
    expect(ACCOUNT_ROLES.filter((r) => isBankGuest(r))).toEqual(['bank_guest']);
    expect(isBankGuest(null)).toBe(false);
    expect(isBankGuest(undefined)).toBe(false);
  });

  it('holds no capability', () => {
    for (const can of [
      canManageMembers,
      canEditSettings,
      canSendMessages,
      canViewOnly,
      canDeleteAccount,
      canTransferOwnership,
      canLeadTeam,
      canManageTeams,
      canInviteMembers,
      canDownloadRecording,
    ]) {
      expect(can('bank_guest'), can.name).toBe(false);
    }
  });
});

describe('canUseMeetings', () => {
  it('every staff role, never a bank guest (migration 106)', () => {
    expect(ACCOUNT_ROLES.filter((r) => canUseMeetings(r))).toEqual([
      ...STAFF_ROLES,
    ]);
  });
});

describe('canCreateMeetings', () => {
  it('team leader and up, as the meetings INSERT policy allows (111)', () => {
    expect(ACCOUNT_ROLES.filter((r) => canCreateMeetings(r))).toEqual([
      'team_leader',
      'admin',
      'owner',
    ]);
  });
});

describe('canDownloadRecording', () => {
  it('team leader and up, as the recording route allows', () => {
    expect(ACCOUNT_ROLES.filter((r) => canDownloadRecording(r))).toEqual([
      'team_leader',
      'admin',
      'owner',
    ]);
  });
});

describe('canViewAllCalls', () => {
  it('owner and admin only, as pbx_can_view_call (113)', () => {
    expect(ACCOUNT_ROLES.filter((r) => canViewAllCalls(r))).toEqual([
      'admin',
      'owner',
    ]);
  });
});

describe('canViewUnroutedCalls', () => {
  it('owner and admin only, the people who add phone routes', () => {
    expect(ACCOUNT_ROLES.filter((r) => canViewUnroutedCalls(r))).toEqual([
      'admin',
      'owner',
    ]);
  });
});

// Only owners and admins add people (099 gave team leaders a share; 175
// took it back). Changing roles, removing and deactivating are admin+ too.
describe('adding people (migration 175)', () => {
  it('canInviteMembers: admin and up', () => {
    expect(ACCOUNT_ROLES.filter((r) => canInviteMembers(r))).toEqual([
      'admin',
      'owner',
    ]);
  });

  it('a team leader still does not manage the roster', () => {
    expect(canManageMembers('team_leader')).toBe(false);
  });

  it('owner and admin may grant every role but owner', () => {
    for (const caller of ['owner', 'admin'] as const) {
      expect(ACCOUNT_ROLES.filter((r) => canGrantRole(caller, r))).toEqual([
        'bank_guest',
        'viewer',
        'agent',
        'team_leader',
        'admin',
      ]);
    }
  });

  it('team leaders, agents, viewers and bank guests may grant nothing', () => {
    for (const caller of [
      'team_leader',
      'agent',
      'viewer',
      'bank_guest',
    ] as const) {
      expect(ACCOUNT_ROLES.filter((r) => canGrantRole(caller, r))).toEqual([]);
    }
  });

  it('grantableRoles narrows a picker list, keeping its order', () => {
    expect(grantableRoles('team_leader', ASSIGNABLE_ROLES)).toEqual([]);
    expect(grantableRoles('admin', ASSIGNABLE_ROLES)).toEqual([
      ...ASSIGNABLE_ROLES,
    ]);
    expect(grantableRoles('agent', ASSIGNABLE_ROLES)).toEqual([]);
    expect(grantableRoles(null, ASSIGNABLE_ROLES)).toEqual([]);
  });
});

// Migration 140: authorize_member_password_change wants a live owner /
// admin who strictly outranks the person (in this workspace and in each
// of the person's others, which only the database can see).
describe('canRemoveMember (287)', () => {
  const removable = (caller: AccountRole) =>
    ACCOUNT_ROLES.filter((r) => canRemoveMember(caller, r));
  it('only the owner removes an admin, nobody the owner', () => {
    expect(removable('owner')).toEqual(
      ACCOUNT_ROLES.filter((r) => r !== 'owner')
    );
    expect(removable('admin')).toEqual(
      ACCOUNT_ROLES.filter((r) => r !== 'owner' && r !== 'admin')
    );
    expect(removable('team_leader')).toEqual([]);
  });
});

describe('canChangePasswordOf (140)', () => {
  it('an admin: team leaders, agents, viewers and bank guests', () => {
    expect(
      ACCOUNT_ROLES.filter((r) => canChangePasswordOf('admin', r))
    ).toEqual(['bank_guest', 'viewer', 'agent', 'team_leader']);
  });

  it('the owner: everyone but another owner', () => {
    expect(
      ACCOUNT_ROLES.filter((r) => canChangePasswordOf('owner', r))
    ).toEqual(['bank_guest', 'viewer', 'agent', 'team_leader', 'admin']);
  });

  it('nobody for their own role, so never for themselves', () => {
    for (const role of ACCOUNT_ROLES) {
      expect(canChangePasswordOf(role, role)).toBe(false);
    }
  });

  it('nobody below admin, even for people they outrank', () => {
    for (const caller of [
      'team_leader',
      'agent',
      'viewer',
      'bank_guest',
    ] as const) {
      expect(
        ACCOUNT_ROLES.filter((r) => canChangePasswordOf(caller, r))
      ).toEqual([]);
    }
  });
});

describe('group capabilities (114)', () => {
  it('view-all and sync are owner and admin only', () => {
    expect(ACCOUNT_ROLES.filter((r) => canViewAllGroups(r))).toEqual([
      'admin',
      'owner',
    ]);
    expect(ACCOUNT_ROLES.filter((r) => canSyncGroups(r))).toEqual([
      'admin',
      'owner',
    ]);
  });
  it('deleting a left group from the CRM is owner and admin only', () => {
    expect(ACCOUNT_ROLES.filter((r) => canDeleteGroups(r))).toEqual([
      'admin',
      'owner',
    ]);
  });
  it('overriding group consent is owner and admin only', () => {
    expect(ACCOUNT_ROLES.filter((r) => canOverrideGroupConsent(r))).toEqual([
      'admin',
      'owner',
    ]);
  });
  it('create is agent and up, never viewer or bank guest', () => {
    expect(ACCOUNT_ROLES.filter((r) => canCreateGroups(r)).sort()).toEqual([
      'admin',
      'agent',
      'owner',
      'team_leader',
    ]);
  });
});

describe('canEditDetailsOf (167)', () => {
  it('follows the password rule exactly', () => {
    for (const caller of ACCOUNT_ROLES) {
      for (const target of ACCOUNT_ROLES) {
        expect(canEditDetailsOf(caller, target)).toBe(
          canChangePasswordOf(caller, target)
        );
      }
    }
  });

  it('an admin edits those below them, never another admin', () => {
    expect(canEditDetailsOf('admin', 'agent')).toBe(true);
    expect(canEditDetailsOf('admin', 'admin')).toBe(false);
    expect(canEditDetailsOf('owner', 'admin')).toBe(true);
  });
});

describe('canImportWhatsAppHistory (400)', () => {
  it('owner and admin only, as wa_history_import_create', () => {
    expect(ACCOUNT_ROLES.filter((r) => canImportWhatsAppHistory(r))).toEqual([
      'admin',
      'owner',
    ]);
  });
});
