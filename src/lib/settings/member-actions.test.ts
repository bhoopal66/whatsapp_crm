import { describe, expect, it } from 'vitest';
import type { AccountRole } from '@/lib/auth/roles';
import {
  memberActions,
  separatorBefore,
  type MemberActionInput,
} from './member-actions';

const VIEWER = 'viewer-id';

function input(
  viewerRole: AccountRole | null,
  member: Partial<MemberActionInput['member']> & { role: AccountRole },
  extra: Partial<Omit<MemberActionInput, 'member' | 'viewerRole'>> = {}
): MemberActionInput {
  return {
    viewerRole,
    viewerId: VIEWER,
    member: { user_id: 'member-id', deactivated_at: null, ...member },
    holdsLeftWork: false,
    holdsKeys: false,
    busy: false,
    ...extra,
  };
}

const keys = (i: MemberActionInput) => memberActions(i).map((a) => a.key);

describe('memberActions', () => {
  it('owner row: only the own-WhatsApp switch and number, never edit, deactivate or remove', () => {
    expect(keys(input('admin', { role: 'owner' }))).toEqual([
      'personalWhatsapp',
      'whatsappNumber',
    ]);
    expect(keys(input('owner', { role: 'owner', user_id: 'other' }))).toEqual([
      'personalWhatsapp',
      'whatsappNumber',
    ]);
  });

  it('own row: nothing that acts on yourself beyond the WhatsApp number', () => {
    expect(keys(input('admin', { role: 'admin', user_id: VIEWER }))).toEqual([
      'personalWhatsapp',
      'whatsappNumber',
    ]);
    expect(
      keys(
        input('owner', { role: 'owner', user_id: VIEWER }, { holdsKeys: true })
      )
    ).toEqual(['personalWhatsapp', 'whatsappNumber', 'handover']);
  });

  it('a switch shows the state the member holds, both ways', () => {
    const state = (m: Partial<MemberActionInput['member']>) =>
      Object.fromEntries(
        memberActions(input('admin', { role: 'agent', ...m }))
          .filter((a) => a.kind === 'toggle')
          .map((a) => [a.key, a.checked])
      );
    expect(
      state({
        may_connect_personal_whatsapp: false,
        may_review_all_calls: true,
      })
    ).toEqual({ personalWhatsapp: false, reviewAllCalls: true });
    expect(
      state({
        may_connect_personal_whatsapp: true,
        may_review_all_calls: false,
      })
    ).toEqual({ personalWhatsapp: true, reviewAllCalls: false });
  });

  it('admin viewing an agent: every action, in menu order', () => {
    const actions = memberActions(
      input('admin', {
        role: 'agent',
        may_connect_personal_whatsapp: true,
        may_review_all_calls: false,
      })
    );
    expect(actions).toEqual([
      { key: 'coordinatorBanks', kind: 'action', disabled: false },
      {
        key: 'personalWhatsapp',
        kind: 'toggle',
        checked: true,
        disabled: false,
      },
      {
        key: 'reviewAllCalls',
        kind: 'toggle',
        checked: false,
        disabled: false,
      },
      { key: 'editDetails', kind: 'action', disabled: false },
      { key: 'whatsappNumber', kind: 'action', disabled: false },
      { key: 'setPassword', kind: 'action', disabled: false },
      { key: 'deactivate', kind: 'action', disabled: false },
      { key: 'remove', kind: 'danger', disabled: false },
    ]);
  });

  it('a team leader can hold coordinator banks; a viewer cannot', () => {
    expect(keys(input('admin', { role: 'team_leader' }))).toContain(
      'coordinatorBanks'
    );
    expect(keys(input('admin', { role: 'viewer' }))).not.toContain(
      'coordinatorBanks'
    );
    // A viewer cannot have their own WhatsApp but can review calls.
    expect(keys(input('admin', { role: 'viewer' }))).toEqual([
      'reviewAllCalls',
      'editDetails',
      'whatsappNumber',
      'setPassword',
      'deactivate',
      'remove',
    ]);
  });

  it('admin viewing an admin: no edit, password or remove; deactivate stays', () => {
    expect(keys(input('admin', { role: 'admin' }))).toEqual([
      'personalWhatsapp',
      'whatsappNumber',
      'deactivate',
    ]);
  });

  it('owner viewing an admin: edit, password and remove too', () => {
    expect(keys(input('owner', { role: 'admin' }))).toEqual([
      'personalWhatsapp',
      'editDetails',
      'whatsappNumber',
      'setPassword',
      'deactivate',
      'remove',
    ]);
  });

  it('bank guest row: no banks, WhatsApp or call review', () => {
    expect(keys(input('admin', { role: 'bank_guest' }))).toEqual([
      'editDetails',
      'whatsappNumber',
      'setPassword',
      'deactivate',
      'remove',
    ]);
  });

  it('deactivated member: switches gone, reactivate instead of deactivate', () => {
    const gone = { role: 'agent' as const, deactivated_at: '2026-12-01' };
    expect(keys(input('admin', gone))).toEqual([
      'editDetails',
      'whatsappNumber',
      'setPassword',
      'reactivate',
      'remove',
    ]);
    // Hand over only once they left holding work, or made live keys.
    expect(keys(input('admin', gone, { holdsLeftWork: true }))).toEqual([
      'editDetails',
      'whatsappNumber',
      'setPassword',
      'handover',
      'reactivate',
      'remove',
    ]);
    // Left work on an active member offers no hand-over.
    expect(
      keys(input('admin', { role: 'agent' }, { holdsLeftWork: true }))
    ).not.toContain('handover');
  });

  it('a viewer who cannot manage members keeps only the ungated buttons', () => {
    expect(keys(input('team_leader', { role: 'agent' }))).toEqual([
      'coordinatorBanks',
      'deactivate',
    ]);
    expect(keys(input(null, { role: 'agent' }, { holdsKeys: true }))).toEqual([
      'coordinatorBanks',
      'handover',
      'deactivate',
    ]);
  });

  describe('personal WhatsApp number', () => {
    const offered = (i: MemberActionInput) =>
      keys(i).includes('whatsappNumber');

    it.each(['owner', 'admin'] as const)(
      '%s viewer: offered on a self row, an owner row and an inactive row',
      (viewer) => {
        expect(offered(input(viewer, { role: viewer, user_id: VIEWER }))).toBe(
          true
        );
        expect(
          offered(input(viewer, { role: 'owner', user_id: 'other-owner' }))
        ).toBe(true);
        expect(
          offered(
            input(viewer, { role: 'agent', deactivated_at: '2026-12-01' })
          )
        ).toBe(true);
      }
    );

    it.each(['team_leader', 'agent', 'viewer'] as const)(
      '%s viewer: never offered',
      (viewer) => {
        for (const role of ['owner', 'admin', 'agent'] as const) {
          expect(offered(input(viewer, { role }))).toBe(false);
        }
        expect(offered(input(viewer, { role: viewer, user_id: VIEWER }))).toBe(
          false
        );
      }
    );

    it('a one-shot action, disabled while the row is busy', () => {
      const pick = (busy: boolean) =>
        memberActions(input('admin', { role: 'agent' }, { busy })).find(
          (a) => a.key === 'whatsappNumber'
        );
      expect(pick(false)).toEqual({
        key: 'whatsappNumber',
        kind: 'action',
        disabled: false,
      });
      expect(pick(true)?.disabled).toBe(true);
    });

    it('sits right after edit details when both are there', () => {
      for (const viewer of ['owner', 'admin'] as const) {
        const k = keys(input(viewer, { role: 'agent' }));
        expect(k).toContain('editDetails');
        expect(k.indexOf('whatsappNumber')).toBe(k.indexOf('editDetails') + 1);
      }
    });
  });

  it('a busy row disables every item', () => {
    const actions = memberActions(
      input('owner', { role: 'agent' }, { busy: true })
    );
    expect(actions.length).toBeGreaterThan(0);
    expect(actions.every((a) => a.disabled === true)).toBe(true);
  });
});

describe('separatorBefore', () => {
  it('draws one line above the deactivate / remove group', () => {
    const actions = memberActions(input('admin', { role: 'agent' }));
    const lines = actions
      .map((a, i) => (separatorBefore(actions, i) ? a.key : null))
      .filter(Boolean);
    expect(lines).toEqual(['deactivate']);
  });

  it('no line when the end group is all there is, or nothing precedes it', () => {
    const onlyEnd = memberActions(input('team_leader', { role: 'viewer' }));
    expect(onlyEnd.map((a) => a.key)).toEqual(['deactivate']);
    expect(separatorBefore(onlyEnd, 0)).toBe(false);
    const gone = memberActions(
      input('owner', { role: 'admin', deactivated_at: 'x' })
    );
    expect(gone.map((a) => a.key)).toEqual([
      'editDetails',
      'whatsappNumber',
      'setPassword',
      'reactivate',
      'remove',
    ]);
    expect(gone.map((_, i) => separatorBefore(gone, i))).toEqual([
      false,
      false,
      false,
      true,
      false,
    ]);
  });
});
